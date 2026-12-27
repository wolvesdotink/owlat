import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { internal } from '../_generated/api';
import type { Id, TableNames } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { referencesTo, schemaTables, type ValidatorJson } from './helpers/schemaFields';

/**
 * Schema coverage gate for the purge of a connected mailbox
 * (`mail/external/accountTeardown.ts` `_purgeChunk`). One row is seeded for
 * every schema field that can name a mailbox; whatever the purge leaves must be
 * listed here with the reason. A new table under a mailbox fails until its rows
 * are deleted or it is listed.
 */

const KEPT: Record<string, string> = {
	'externalMailOAuthStates.intent.mailboxId': 'A sign-in handshake; it expires within minutes.',
	'mailAuditLog.mailboxId': 'Security trail of mailbox access; aged out after 30 days.',
	'mailDrafts.sendAsMailboxId': 'A draft in another mailbox; it is that mailbox’s.',
	'mailSnippets.mailboxIds[]': 'An organization’s saved reply; its admins still manage it.',
	'mailThreadVisits.mailboxId': 'The member’s own reading state; it goes with the member.',
	'mailboxRequests.fulfilledMailboxId': 'A member’s request; it keeps an id that dangles.',
	'mailboxMoves.hostedMailboxId': 'Names a hosted mailbox; only a connected one is purged here.',
	'mcpClientActivity.mailboxId': 'The log of a member’s own AI clients; it goes with them.',
	'mcpClients.mailboxIds[]': 'A member’s AI client; the id opens nothing any more.',
	'mcpPendingActions.mailboxId': 'A write a member’s AI client asked for; it expires.',
	'semanticFiles.sourceMailboxId':
		'A captured file a person may have renamed, which the row does not record. Nobody can open it without the mailbox (lib/semanticFileAccess.ts).',
	'threadPurgeJobs.mailboxId':
		'Ids of a brief being deleted, no content; the job deletes its row when it is done.',
	'todayStates.hiddenMailboxIds[]': 'A member’s own Today state; the id matches nothing any more.',
	'todayStates.marks[].key': 'As above.',
};

/** Rows the mailbox's own account carries; the purge finds them through it. */
const DELETED_WITH_ACCOUNT = new Set([
	'externalMailFolderSync.mailboxId',
	'mailboxMigrations.mailboxId',
	'mailboxMoves.sourceMailboxId',
]);

/** Field values a table needs to be read as this mailbox's row. */
const FIXED_FIELDS: Partial<Record<TableNames, Record<string, unknown>>> = {
	senderMemory: { scope: 'mailbox' },
};

type IdOf = (table: string) => Promise<string>;

/** The smallest value `validator` accepts, with `path` (if any) leading to `target`. */
async function valueOf(
	validator: ValidatorJson,
	idOf: IdOf,
	path: string[] = [],
	target?: string
): Promise<unknown> {
	switch (validator.kind) {
		case 'object': {
			const [head, ...rest] = path;
			const out: Record<string, unknown> = {};
			for (const [key, field] of Object.entries(validator.fields ?? {})) {
				if (key === head) out[key] = await valueOf(field, idOf, rest, target);
				else if (field.isOptional !== 'optional') out[key] = await valueOf(field, idOf);
			}
			return out;
		}
		case 'array':
			if (path[0] !== '[]') return [];
			return [await valueOf(validator.element!, idOf, path.slice(1), target)];
		case 'record':
			return {};
		case 'union': {
			const member =
				target === undefined
					? validator.members![0]!
					: validator.members!.find((one) => leadsToMailbox(one, path));
			return valueOf(member!, idOf, path, target);
		}
		case 'id':
			return target ?? (await idOf(validator.tableName!));
		case 'literal':
			return validator.value;
		case 'string':
			return 'x';
		case 'boolean':
			return false;
		case 'int64':
			return 1n;
		case 'float64':
			return 1;
		default:
			return null;
	}
}

function leadsToMailbox(validator: ValidatorJson, path: string[]): boolean {
	if (validator.kind === 'union') {
		return validator.members!.some((one) => leadsToMailbox(one, path));
	}
	const [head, ...rest] = path;
	if (head === undefined) return validator.kind === 'id' && validator.tableName === 'mailboxes';
	if (head === '[]') return validator.kind === 'array' && leadsToMailbox(validator.element!, rest);
	const field = validator.fields?.[head];
	return field !== undefined && leadsToMailbox(field, rest);
}

const stepsOf = (field: string) => field.replaceAll('[]', '.[]').split('.');

/** Inserts minimal rows; an id a row needs names a row of another mailbox. */
function rowMaker(ctx: MutationCtx) {
	const others = new Map<string, string>();
	async function insert(
		table: TableNames,
		field?: string,
		target?: string,
		extra: Record<string, unknown> = {}
	): Promise<string> {
		const row = (await valueOf(
			schemaTables[table]!.validator,
			idOf,
			field ? stepsOf(field) : [],
			target
		)) as Record<string, unknown>;
		return ctx.db.insert(table, { ...row, ...FIXED_FIELDS[table], ...extra } as never);
	}
	async function idOf(table: string): Promise<string> {
		let id = others.get(table);
		if (!id) {
			id =
				table === '_storage'
					? await ctx.storage.store(new Blob(['x']))
					: await insert(table as TableNames);
			others.set(table, id);
		}
		return id;
	}
	return { insert, idOf };
}

const modules = import.meta.glob('../**/*.*s');

describe('purging a connected mailbox', () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it('deletes or knowingly keeps every row that names the mailbox', async () => {
		const t = convexTest(schema, modules);
		const seeded = await t.run(async (ctx) => {
			const { insert, idOf } = rowMaker(ctx);
			const mailboxId = (await insert('mailboxes')) as Id<'mailboxes'>;
			const accountId = (await insert(
				'externalMailAccounts',
				'mailboxId',
				mailboxId
			)) as Id<'externalMailAccounts'>;
			const rows: Array<{ field: string; id: string }> = [];
			for (const ref of referencesTo('mailboxes')) {
				const [table, ...path] = ref.split('.');
				if (table === 'externalMailAccounts') continue;
				// Tables without a mailbox range of their own, whose rows go with a parent.
				let parents: Record<string, string> = {};
				if (table === 'mailLabelMessages') {
					const labelId = await idOf('mailLabels');
					const labelled = { labelIds: [labelId] };
					const messageId = await insert('mailMessages', 'mailboxId', mailboxId, labelled);
					parents = { labelId, messageId };
				} else if (table === 'threadItems') {
					parents = { mailThreadId: await insert('mailThreads', 'mailboxId', mailboxId) };
				} else if (DELETED_WITH_ACCOUNT.has(ref)) {
					parents = { accountId };
				}
				const id = await insert(table as TableNames, path.join('.'), mailboxId, parents);
				rows.push({ field: ref, id });
			}
			return { mailboxId, accountId, rows };
		});

		await t.mutation(internal.mail.external.accountTeardown._purgeChunk, {
			accountId: seeded.accountId,
			mailboxId: seeded.mailboxId,
		});
		await t.finishAllScheduledFunctions(() => vi.advanceTimersByTime(1));

		const left = await t.run(async (ctx) => {
			const fields: string[] = [];
			for (const row of seeded.rows) {
				if (await ctx.db.get(row.id as Id<'mailboxes'>)) fields.push(row.field);
			}
			return { fields, mailbox: await ctx.db.get(seeded.mailboxId) };
		});
		expect(left.mailbox).toBeNull();
		expect(left.fields.sort()).toEqual(Object.keys(KEPT).sort());
	});
});
