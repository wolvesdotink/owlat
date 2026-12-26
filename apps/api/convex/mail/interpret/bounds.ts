/**
 * Versions and bounds of the interpretation contract (`schema.ts`).
 *
 * Apart from the schemas because reads and mutations need only the numbers,
 * and importing them from `schema.ts` loads all of zod into those modules.
 */

/** Bump when the prompt or the contract changes what is extracted: stored rows are re-run. */
export const INTERPRET_EXTRACTOR_VERSION = 5;
/** Shape version of the sealed `messageInterpretations.payload` JSON. */
export const INTERPRET_PAYLOAD_VERSION = 1;

export const MAX_INTERPRET_ITEMS = 10;
export const MAX_INTERPRET_TRANSITIONS = 10;
export const MAX_INTERPRET_FACTS = 12;
/** "Latest update" lines per locale. */
export const MAX_LATEST_LINES = 2;
export const MAX_QUOTES_PER_CLAIM = 3;
export const MAX_ITEM_OPTIONS = 5;
/** Open items (plus items closed within {@link CLOSED_ITEM_LOOKBACK_MS}) per prompt page. */
export const MAX_PROMPT_ITEMS = 40;
export const MAX_PROMPT_FACTS = 30;
export const CLOSED_ITEM_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/** Clamp lengths, applied by the sanitizer after parsing (a long string must not fail the parse). */
export const INTERPRET_TEXT_LIMITS = {
	assertion: 300,
	display: 200,
	latestLine: 280,
	quote: 400,
	option: 120,
	duePhrase: 120,
	participantName: 120,
	factKeyPart: 80,
	factValueText: 300,
} as const;
