import { sanitizeCsvCell } from '@owlat/shared';
import Papa from 'papaparse';
import type { Id } from '@owlat/api/dataModel';
import { formatDateForCsv } from '~/utils/formatters';

export interface CsvContact {
	_id: Id<'contacts'>;
	email?: string;
	firstName?: string;
	lastName?: string;
	language?: string;
	source?: string;
	createdAt?: number;
	updatedAt?: number;
}

/**
 * Max contact ids to pass to `getPropertyValuesForContacts` in a single call.
 *
 * That query does one `db.get` plus one `by_contact` index range read per id.
 * A Convex transaction can scan at most ~4,096 documents across its index range
 * reads, so passing all ids from a large export (up to 10,000) in one call blew
 * the cap and threw at ~2,000+ contacts — silently breaking CSV export at a
 * reachable size. We chunk well under the cap and merge the per-chunk maps.
 */
export const PROPERTY_VALUES_CHUNK_SIZE = 500;

/**
 * Fetch custom-property values for an arbitrary number of contacts by chunking
 * the ids into `chunkSize` batches and merging the per-chunk maps. Each chunk is
 * a separate query/transaction, so the per-transaction index-range-read cap is
 * never hit no matter how many contacts are exported.
 *
 * The merged shape is identical to a single `getPropertyValuesForContacts` call,
 * so the CSV output is byte-for-byte unchanged.
 */
export async function fetchPropertyValuesChunked(
	contactIds: ReadonlyArray<Id<'contacts'>>,
	fetchChunk: (chunk: Id<'contacts'>[]) => Promise<Record<string, Record<string, string>>>,
	chunkSize: number = PROPERTY_VALUES_CHUNK_SIZE
): Promise<Record<string, Record<string, string>>> {
	const merged: Record<string, Record<string, string>> = {};
	for (let i = 0; i < contactIds.length; i += chunkSize) {
		const chunk = contactIds.slice(i, i + chunkSize);
		const part = await fetchChunk(chunk);
		Object.assign(merged, part);
	}
	return merged;
}

/** The export's row order; a contact without an address comes first. */
export function sortByEmail(contacts: readonly CsvContact[]): CsvContact[] {
	// One collator for the whole sort: `localeCompare` looks the locale up again
	// for every pair.
	const { compare } = new Intl.Collator();
	return [...contacts].sort((a, b) => compare(a.email ?? '', b.email ?? ''));
}

export interface CsvProperty {
	// string key into the per-contact property-values map; callers may pass a
	// branded Id<'contactProperties'> (assignable to string).
	readonly _id: string;
	readonly label: string;
}

/**
 * Build sanitized CSV text for a set of contacts plus their custom property
 * values. Single source of truth for the contacts export — used by both the
 * ExportModal and the bulk-operations composable so the column set and the
 * formula-injection sanitization can't drift apart.
 */
export function buildContactsCsv(
	contacts: CsvContact[],
	propertyValues: Record<string, Record<string, string>> | null | undefined,
	properties: ReadonlyArray<CsvProperty>
): string {
	const headers = [
		'Email',
		'First Name',
		'Last Name',
		'Language',
		'Source',
		'Created At',
		'Updated At',
		...properties.map((p) => p.label),
	];
	const rows = contacts.map((contact) => {
		const values = propertyValues?.[contact._id] ?? {};
		return [
			contact.email ?? '',
			contact.firstName || '',
			contact.lastName || '',
			contact.language || '',
			contact.source ?? '',
			formatDateForCsv(contact.createdAt),
			formatDateForCsv(contact.updatedAt),
			...properties.map((p) => values[p._id] || ''),
		];
	});
	// Neutralize =/+/-/@ formula prefixes in untrusted values (names, custom
	// properties) — quoting alone does not stop spreadsheet formulas.
	const sanitized = rows.map((row) => row.map((cell) => sanitizeCsvCell(String(cell ?? ''))));
	return Papa.unparse({ fields: headers, data: sanitized });
}

/** First address-looking token in a message, so a failure lands next to its row. */
const EMAIL_IN_MESSAGE = /[^\s<>@,;:"']+@[^\s<>@,;:"']+/;

/**
 * Build CSV text for the errors an import came back with.
 *
 * The complete step only ever shows the first handful on screen, and until this
 * existed that was the whole record — the rest of the list was unreachable, so a
 * 400-row import with 90 rejected rows told the operator about five of them and
 * silently dropped the rest. The download carries the FULL list.
 *
 * Messages are backend-formatted sentences (`Invalid email: …`, `Failed to
 * process someone@example.com: …`), so the address is pulled out into its own
 * column on a best-effort basis: with it, the file can be filtered and
 * re-imported; without it, the message column still says everything the screen
 * would have.
 */
export function buildImportErrorsCsv(errors: ReadonlyArray<string>): string {
	const rows = errors.map((message, index) => [
		String(index + 1),
		sanitizeCsvCell(EMAIL_IN_MESSAGE.exec(message)?.[0] ?? ''),
		sanitizeCsvCell(message),
	]);
	return Papa.unparse({ fields: ['#', 'Email', 'Error'], data: rows });
}

/**
 * Parse a CSV/text file into rows of string cells, dropping fully blank rows.
 *
 * Single source of truth for the client-side file parse used by the contacts
 * CSV import and the blocklist import — both wrapped the same
 * `Papa.parse(file, { complete, error })` boilerplate (blank-row filter +
 * mapping Papa's first error to a message). Resolves with the non-blank rows;
 * rejects with an `Error` whose message is the (mapped) parse error so callers
 * can surface it however they like.
 *
 * The delimiter is guessed. `skipEmptyLines: 'greedy'` keeps blank lines (a
 * trailing newline in particular) out of that guess: papaparse only accepts a
 * delimiter when the sampled lines average two or more fields, and one empty
 * line was enough to sink a short `,`/`;`/tab file. A file whose every line
 * has one field still gets no delimiter; papaparse then reads it with `,` and
 * reports `UndetectableDelimiter`, which is the right reading of a
 * one-address-per-line list, so that warning is not fatal. Any other error
 * (an unterminated quote, say) still rejects.
 */
export function parseCsvFile(file: File): Promise<string[][]> {
	return new Promise((resolve, reject) => {
		Papa.parse<string[]>(file, {
			skipEmptyLines: 'greedy',
			complete: (results) => {
				const fatal = results.errors.find((e) => e.code !== 'UndetectableDelimiter');
				if (fatal) {
					reject(new Error(fatal.message || 'Unknown parsing error'));
					return;
				}
				const rows = results.data.filter((row) => row.some((cell) => cell.trim() !== ''));
				resolve(rows);
			},
			error: (parseError) => {
				if (parseError instanceof Error) {
					reject(parseError);
					return;
				}
				// Papa's error callback hands back an Error in the browser; be
				// defensive about a plain `{ message }` shape too.
				const message =
					typeof parseError === 'object' && parseError !== null && 'message' in parseError
						? String((parseError as { message: unknown }).message)
						: String(parseError);
				reject(new Error(message));
			},
		});
	});
}

/** Trigger a client-side CSV file download. */
export function downloadCsv(csv: string, filename: string): void {
	const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.setAttribute('download', filename);
	document.body.appendChild(link);
	link.click();
	document.body.removeChild(link);
	URL.revokeObjectURL(url);
}
