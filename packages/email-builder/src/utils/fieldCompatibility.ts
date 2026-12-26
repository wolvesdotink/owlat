import {
	emailClientColumns,
	emailClientFamilies,
	emailClients,
	type EmailClientColumn,
	type PropertyCompatibility,
} from '@owlat/shared';
import { BRAND_FONTS, fontName } from '@owlat/shared/brandKit';
import { getPropertyCompatibility } from '@owlat/email-renderer';
import { getBlock } from '../registry';
import type { BlockType } from '../types';
import { defaultTheme } from '../defaults';

/** What a field says about the mail clients that show its value differently. */
export interface FieldCompatibility {
	/** The clients' names, for display. */
	clients: string;
	/** What they show, as English registry copy; a web font names its substitute instead. */
	recommendation?: string;
	fallbackFont?: string;
}

/** Names a family once when every client of it that has data is among `columns`. */
function clientNames(columns: readonly EmailClientColumn[]): string {
	const isAffected = (support?: EmailClientColumn) => !!support && columns.includes(support);
	const names = emailClients
		.filter((client) => isAffected(client.support))
		.map(({ family, name }) =>
			emailClients.every(
				(other) => other.family !== family || !other.support || isAffected(other.support)
			)
				? emailClientFamilies[family]
				: name
		);
	return [...new Set(names)].join(', ');
}

const notFull = ({ support }: PropertyCompatibility): EmailClientColumn[] =>
	emailClientColumns.filter((column) => support[column] !== 'full');

function webFontCompatibility(stack: string): FieldCompatibility | undefined {
	const [first = '', ...rest] = stack.split(',');
	const isWebFont = BRAND_FONTS.some(
		(font) => font.webFontUrl && fontName(font.stack) === fontName(first)
	);
	if (!isWebFont || rest.length === 0) return undefined;
	// Whether a client loads web fonts does not depend on the Block, so the text
	// Block's data speaks for every font field.
	const [entry] = getPropertyCompatibility('text', 'fontFamily');
	return entry && { clients: clientNames(notFull(entry)), fallbackFont: fontName(rest.join(',')) };
}

/**
 * The hint beside a Block's field, from the Block module's compatibility data.
 * None for an empty value or the one a new Block starts with, and none where
 * Owlat's own fallback already makes up for the client.
 */
export function fieldCompatibility(
	type: BlockType,
	key: string,
	value: unknown
): FieldCompatibility | undefined {
	if (!value) return undefined;
	if (key === 'fontFamily') return webFontCompatibility(String(value));
	// Only tighter spacing looks different; every client follows wider spacing.
	if (key === 'letterSpacing' && Number(value) > 0) return undefined;
	const entry = getPropertyCompatibility(type, key).find((candidate) => !candidate.owlatHandled);
	const columns = entry ? notFull(entry) : [];
	if (!entry || columns.length === 0) return undefined;
	const initial = getBlock(type)?.createDefault(defaultTheme) as
		| Record<string, unknown>
		| undefined;
	if (value === initial?.[key]) return undefined;
	return { clients: clientNames(columns), recommendation: entry.recommendation };
}
