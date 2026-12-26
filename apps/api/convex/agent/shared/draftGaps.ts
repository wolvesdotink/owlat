/**
 * How a shared-service draft marks a fact it does not have.
 *
 * The one marker is the Answer mode gap placeholder `[[short description]]`
 * (`@owlat/shared/answerMode`): the composer highlights and counts it, and the
 * send guard holds the reply until it is filled. A model left to choose its
 * own marker writes reviewer notes like `[Bitte prüfen: Betrag bestätigen]`,
 * which nothing counts, so their text can go out to the other party. The
 * prompt names the placeholder, and {@link markReviewerNotes} turns the notes a
 * model writes anyway into placeholders before the draft is stored.
 *
 * Pure (no ctx, no 'use node').
 */

import {
	findDraftGaps,
	findLinkGaps,
	formatDraftGap,
	hasDraftGaps,
} from '@owlat/shared/answerMode';
import { htmlToPlainText } from '@owlat/shared/html';
import { splitQuotedHtml, splitQuotedText } from '@owlat/shared/quotedText';

/**
 * The system-prompt paragraph on missing facts. The recallKnowledge sentence
 * only appears when the call passes that tool: a prompt that names a tool the
 * model cannot call invites it to write the call out as text. Where the tool
 * is passed, the name stays (it is how the model ties the instruction to the
 * tool definition), and the sentence says the call is never part of the reply:
 * a model that cannot make a structured call there would otherwise print it,
 * with a made-up result, above the reply. lib/llm/toolMarkup.ts removes what slips
 * through anyway.
 */
export function missingFactInstruction(hasRecallTool: boolean): string {
	const fetch = hasRecallTool
		? ' call the recallKnowledge tool to fetch it rather than guessing. Make that call as a tool call, never as text: the reply contains no tool calls, parameters or tool results. If recall returns nothing relevant,'
		: '';
	return `If you need a specific fact to answer accurately — a price, policy, date,
order status, or a commitment we made — and it is NOT already in the provided
context,${fetch} do NOT assert the missing fact: answer only what the context
supports, and where the reply needs the fact, write [[short description of
what is missing]] in its place. A person fills each placeholder in before the
reply is sent. This is the only way to mark something for them: no notes in
single brackets, comments or reminders such as [Please confirm: ...]. Never
invent facts, prices, policies, or commitments.`;
}

/**
 * Openings of a reviewer note, in the languages the app ships (English and
 * German) plus the usual shorthand. Matched at the start of a bracket's
 * content, case-insensitively, and only as whole words.
 */
const REVIEWER_NOTE_OPENINGS = [
	'please (?:confirm|check|verify|add|insert|fill in|complete|update|review|adjust|clarify)',
	'to be (?:confirmed|checked|verified|added|completed|clarified|defined|determined)',
	'needs? (?:confirmation|checking|verification|review)',
	'(?:confirm|check|verify|insert|add|fill in|missing|placeholder)',
	'note(?: to (?:self|(?:the )?reviewer))?',
	'reviewer note',
	'(?:todo|tbd|tbc|fixme)',
	'bitte (?:prüfen|überprüfen|ergänzen|bestätigen|einfügen|eintragen|anpassen|klären|nachtragen|nachreichen)',
	'zu (?:prüfen|ergänzen|bestätigen|klären)',
	'(?:prüfen|überprüfen|ergänzen|bestätigen|einfügen|eintragen|klären|nachtragen|fehlt|offen)',
	'(?:platzhalter|hinweis|anmerkung|notiz)',
];

const REVIEWER_NOTE = new RegExp(
	`^(?:${REVIEWER_NOTE_OPENINGS.join('|')})(?![\\p{L}\\p{N}])`,
	'iu'
);

/**
 * A single-bracket span on one line: not half of a `[[...]]` placeholder, not
 * a markdown link `[text](url)` or reference `[text][1]`.
 */
const SINGLE_BRACKET = /(?<!\[)\[([^[\]\n]{1,400})\](?![[\]()])/gu;

/** {@link markReviewerNotes} for one line. Quoted lines are left alone. */
function markLine(line: string): string {
	if (line.trimStart().startsWith('>')) return line;
	return line.replace(SINGLE_BRACKET, (span, content: string) =>
		REVIEWER_NOTE.test(content.trim()) ? formatDraftGap(content) : span
	);
}

/**
 * Rewrite each single-bracket reviewer note in a draft (`[Bitte prüfen: ...]`,
 * `[Please confirm: ...]`, `[TODO ...]`) into a `[[...]]` placeholder, so the
 * composer and the send guard count it. Only a bracket that opens like a
 * reviewer note changes: `[1]` references, markdown links, `[EXTERNAL]` tags
 * and the quoted original keep their text.
 */
export function markReviewerNotes(text: string): string {
	const split = splitQuotedText(text);
	const fresh = split.fresh.split('\n').map(markLine).join('\n');
	return split.hasQuote ? `${fresh}\n${split.quoted}` : fresh;
}

/** A reply body as a send path has it: HTML (Postbox) and/or plain text. */
export interface DraftBody {
	html?: string | undefined;
	text?: string | undefined;
}

/**
 * Whether the authored part of a reply still holds a `[[...]]` placeholder.
 * A placeholder in the quoted original belongs to the mail being answered,
 * and the composer neither highlights nor counts it. The split is the shared
 * quote-aware one (`@owlat/shared/quotedText`) the composer's gap count uses
 * (web `freshDraftGaps`). The HTML decides when there is HTML, since the plain
 * text is derived from it and may not mark the quote. A link can hold a
 * placeholder that its text does not show, and that counts too.
 *
 * The send guard (`mail/ai/composeDraftStore.assertNoAnswerGaps`) refuses on
 * it, and the Team inbox stores it with an agent draft
 * (`inbox/stepOutputs.recordDraftOutput`) as `isDraftGapGuarded`.
 */
export function authoredDraftHasGaps({ html, text }: DraftBody): boolean {
	if (!html?.trim()) return hasDraftGaps(splitQuotedText(text ?? '').fresh);
	const { fresh } = splitQuotedHtml(html);
	return hasDraftGaps(htmlToPlainText(fresh)) || findLinkGaps(fresh).length > 0;
}

/**
 * The missing facts a freshly written draft leaves open: the label of every
 * placeholder in its authored part, reviewer notes included (they are counted
 * as placeholders first, the same way {@link markReviewerNotes} stores them),
 * each once. A draft with any of these is not shown until the owner answers
 * them or chooses to draft with what they have (mail/ai/gapQuestions.ts).
 */
export function authoredGapLabels(text: string): string[] {
	const fresh = splitQuotedText(markReviewerNotes(text)).fresh;
	const seen = new Set<string>();
	const labels: string[] = [];
	for (const { label } of findDraftGaps(fresh)) {
		const key = label.toLocaleLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		labels.push(label);
	}
	return labels;
}

/** A single bracket opened on a line, closed or not yet: its content so far. */
const OPENED_BRACKET = /(?<!\[)\[(?!\[)([^[\]\n]{0,400})/gu;

/**
 * Whether short text leaves a fact open, also while it is still being written
 * or was cut off: a placeholder or reviewer note, finished or not
 * (`[[invoice total`, `[TBD: date`). For text that is used as it is, like a
 * suggested reply.
 */
export function leavesFactOpen(text: string): boolean {
	if (text.includes('[[') || authoredGapLabels(text).length > 0) return true;
	for (const match of text.matchAll(OPENED_BRACKET)) {
		if (REVIEWER_NOTE.test((match[1] ?? '').trim())) return true;
	}
	return false;
}
