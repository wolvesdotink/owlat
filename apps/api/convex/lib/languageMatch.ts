/**
 * Which of an email's languages a recipient's language gets: the one rule for
 * campaigns, automations and transactional sends.
 *
 * Tags come from forms, imports and API requests, so letter case and `_` for
 * `-` make no difference. The first of these that `available` holds wins, in
 * its own spelling there:
 *   1. the language itself;
 *   2. the same language with less detail (`pt-BR` gets `pt`);
 *   3. a more detailed form of it (`pt` gets `pt-BR`), the earliest in
 *      `available` when there are several.
 * One region never gets another's: `pt-BR` does not get `pt-PT`.
 */
export function matchLanguage(requested: string, available: readonly string[]): string | undefined {
	const wanted = normalizeTag(requested);
	if (!wanted) return undefined;
	const subtags = wanted.split('-');
	for (let length = subtags.length; length > 0; length--) {
		const tag = subtags.slice(0, length).join('-');
		const match = available.find((language) => normalizeTag(language) === tag);
		if (match !== undefined) return match;
	}
	return available.find((language) => normalizeTag(language).startsWith(`${wanted}-`));
}

function normalizeTag(tag: string): string {
	return tag.trim().toLowerCase().replaceAll('_', '-');
}
