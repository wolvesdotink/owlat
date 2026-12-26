/**
 * The pure filter EVALUATOR — the half of `mail/filters.ts` that has no `ctx`.
 *
 * Split out of that module purely for size (CONVENTIONS.md's ~500 LOC cap);
 * `./filters` re-exports every name here, so the delivery pipeline, the dry-run
 * preview and the retroactive sweep keep importing from one place and can never
 * disagree about what a rule means.
 *
 * NO `eval`, no shell-out: the dispatcher below is pure JS over a fixed
 * allowlist of operators.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { DatabaseReader } from '../_generated/server';
import type { ArrivalFilterActionType } from '@owlat/shared/arrival';
import { senderDomainOf } from '@owlat/shared/senderTrust';
import { emailDomain } from '@owlat/shared/spfAlignment';
import { openStoredInlineBody } from '../lib/messageBodyStore';
import { HeaderFields, headerNameOf, type HeaderBlock } from './filterHeaders';

type Condition = Doc<'mailFilters'>['conditions'][number];

export interface EvalMessage {
	from: string;
	to: string[];
	cc: string[];
	subject: string;
	bodyText?: string;
	bodyHtml?: string;
	/** `bodyText` and `bodyHtml` are not the whole body: the rest was cut or is in a blob. */
	isBodyPartial?: boolean;
	/** Absent when the caller cannot read the headers: a condition on one is then not settled. */
	headerBlock?: HeaderBlock;
	size: number;
	hasAttachment: boolean;
}

/**
 * What the ingest actions hand the delivery mutations of a body part that is
 * too long to store inline, since a mutation cannot read the blob it went to.
 * For the filters only; never stored.
 */
export interface LongBody {
	text?: string;
	html?: string;
	/** A part was longer than {@link FILTER_BODY_CHARS}. */
	isCut: boolean;
}

/**
 * How much of a long body part the conditions see. A condition over the whole
 * mailbox's filters has to finish within one mutation, whatever a sender puts
 * into the message.
 */
export const FILTER_BODY_CHARS = 512 * 1024;

/**
 * How much of each body part a `matches` pattern runs over: what an inline part
 * can hold. A pattern's cost can grow with the square of the text, and a
 * delivery that times out on it loses the message.
 */
const PATTERN_PART_CHARS = 64 * 1024;

/** The first `max` characters, without half of a surrogate pair, which Convex refuses. */
function cutText(text: string, max: number): string {
	const last = text.charCodeAt(max - 1);
	const isPairSplit = text.length > max && last >= 0xd800 && last <= 0xdbff;
	return text.slice(0, isPairSplit ? max - 1 : max);
}

const isWordAt = (text: string, index: number) => /\w/.test(text.charAt(index));

/** The start of a body part a pattern runs over. A word is not cut, so `\b` holds at the end. */
function patternPart(text: string): string {
	let end = PATTERN_PART_CHARS;
	if (text.length <= end) return text;
	while (end > 0 && isWordAt(text, end - 1) && isWordAt(text, end)) end -= 1;
	return text.slice(0, end);
}

/** The part of a long body the conditions see; undefined when nothing is long. */
export function longBodyOf(parts: { text?: string; html?: string }): LongBody | undefined {
	const { text, html } = parts;
	if (text === undefined && html === undefined) return undefined;
	return {
		...(text !== undefined ? { text: cutText(text, FILTER_BODY_CHARS) } : {}),
		...(html !== undefined ? { html: cutText(html, FILTER_BODY_CHARS) } : {}),
		isCut: (text?.length ?? 0) > FILTER_BODY_CHARS || (html?.length ?? 0) > FILTER_BODY_CHARS,
	};
}

/**
 * The message with its long body parts in place. They are all it lacked, so a
 * text part that is still absent does not exist.
 */
export function withLongBody(message: EvalMessage, longBody: LongBody | undefined): EvalMessage {
	if (!longBody) return message;
	return {
		...message,
		bodyText: longBody.text ?? message.bodyText ?? '',
		bodyHtml: longBody.html ?? message.bodyHtml,
		isBodyPartial: longBody.isCut,
	};
}

export interface EvalResultAction {
	type:
		| 'moveToFolder'
		| 'addLabel'
		| 'markRead'
		| 'markFlagged'
		| 'forward'
		| 'delete'
		| 'pinToSection'
		| 'discard'
		// Settled before the filters act (`senderTrust.ts`), so a no-op here.
		| 'neverSpam'
		// Read on arrival. Explicit no-ops in this evaluator's
		// consumers (`resolveFilterOutcome`, the retroactive run): handled by
		// lane rules in the arrival hook.
		| ArrivalFilterActionType;
	folderId?: Id<'mailFolders'>;
	labelId?: Id<'mailLabels'>;
	forwardTo?: string;
	sectionName?: string;
	hours?: number;
	/** The filter this action came from, and its priority (exclusive winners, §6.2). */
	filterId?: Id<'mailFilters'>;
	priority?: number;
}

export interface EvalResult {
	matchedFilterIds: Id<'mailFilters'>[];
	actions: EvalResultAction[];
	stopped: boolean;
}

/**
 * One message's fields as the conditions compare them. The body is lowercased
 * at most once: it can be hundreds of kilobytes and every `body:` rule of the
 * mailbox reads it.
 */
class MessageFields {
	private loweredBody: string | undefined;
	private loweredPatternBody: string | undefined;
	private headerFields: HeaderFields | undefined;

	constructor(readonly message: EvalMessage) {}

	get body(): string {
		if (this.loweredBody === undefined) {
			const { bodyText, bodyHtml } = this.message;
			this.loweredBody = ((bodyText ?? '') + ' ' + (bodyHtml ?? '')).toLowerCase();
		}
		return this.loweredBody;
	}

	/** The body a pattern runs over; each part has its own limit, so neither hides the other. */
	get patternBody(): string {
		if (this.loweredPatternBody === undefined) {
			const { bodyText, bodyHtml } = this.message;
			this.loweredPatternBody =
				`${patternPart(bodyText ?? '')} ${patternPart(bodyHtml ?? '')}`.toLowerCase();
		}
		return this.loweredPatternBody;
	}

	get isPatternBodyCut(): boolean {
		const { bodyText, bodyHtml } = this.message;
		return [bodyText, bodyHtml].some((part) => (part?.length ?? 0) > PATTERN_PART_CHARS);
	}

	get headers(): HeaderFields | undefined {
		const { headerBlock } = this.message;
		if (headerBlock) this.headerFields ??= new HeaderFields(headerBlock);
		return this.headerFields;
	}
}

function fieldValue(fields: MessageFields, field: string): unknown {
	const { message } = fields;
	switch (field) {
		case 'from':
			return message.from.toLowerCase();
		case 'to':
			return message.to.join(' ').toLowerCase();
		case 'cc':
			return message.cc.join(' ').toLowerCase();
		case 'subject':
			return (message.subject ?? '').toLowerCase();
		case 'body':
			return fields.body;
		case 'size':
			return message.size;
		case 'hasAttachment':
			return message.hasAttachment;
		default:
			return '';
	}
}

function compileRegex(pattern: string): RegExp | null {
	try {
		return new RegExp(pattern, 'i');
	} catch {
		return null;
	}
}

/**
 * Whether more text can turn a hit of this pattern into a miss: it asks for the
 * end of the text, for something that is not there, or for the start when the
 * text part is what was not seen. Escaped characters and character classes are
 * literal text.
 */
function dependsOnTheRest(pattern: string, isStartSeen: boolean): boolean {
	const syntax = pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, '');
	return /\$|\(\?<?!/.test(syntax) || (!isStartSeen && syntax.includes('^'));
}

/**
 * Whether a condition on a named header holds; undefined when the headers, or
 * the rest of them, were not seen. A repeated header is met by any of its
 * values, and a missing one reads as empty.
 */
function headerVerdict(condition: Condition, headers: HeaderFields | undefined) {
	const name = headerNameOf(condition.headerName);
	if (!name) return false;
	if (!headers) return undefined;
	const values = headers.values(name).map((value) => value.toLowerCase());
	if (condition.op === 'notContains') {
		if (!values.every((value) => valueMatches(condition, value))) return false;
		return headers.isCut ? undefined : true;
	}
	if (values.some((value) => valueMatches(condition, value))) return true;
	if (headers.isCut) return undefined;
	return values.length === 0 && valueMatches(condition, '');
}

/** Whether a condition holds; undefined when a part of the message that was not seen decides it. */
function conditionVerdict(condition: Condition, fields: MessageFields): boolean | undefined {
	if (condition.field === 'header') return headerVerdict(condition, fields.headers);
	if (condition.field !== 'body') return conditionMatches(condition, fields);
	const value = condition.value ?? '';
	const isPattern = condition.op === 'matches';
	const isMatch = conditionMatches(condition, fields);
	const isUnseen = fields.message.isBodyPartial === true || (isPattern && fields.isPatternBodyCut);
	if (!isUnseen || value === '' || (isPattern && !compileRegex(value))) return isMatch;
	// Only a hit settles it: the text may still follow in the rest.
	if (condition.op === 'notContains') return isMatch ? undefined : false;
	if (condition.op === 'contains') return isMatch ? true : undefined;
	const isStartSeen = fields.message.bodyText !== undefined;
	if (isPattern) return isMatch && !dependsOnTheRest(value, isStartSeen) ? true : undefined;
	return undefined;
}

function conditionMatches(condition: Condition, fields: MessageFields): boolean {
	const isBodyPattern = condition.field === 'body' && condition.op === 'matches';
	return valueMatches(
		condition,
		isBodyPattern ? fields.patternBody : fieldValue(fields, condition.field)
	);
}

function valueMatches(condition: Condition, lhs: unknown): boolean {
	const value = (condition.value ?? '').toLowerCase();
	switch (condition.op) {
		case 'contains':
			return typeof lhs === 'string' && value.length > 0 && lhs.includes(value);
		case 'notContains':
			return typeof lhs === 'string' && (value.length === 0 || !lhs.includes(value));
		case 'equals':
			// An address never starts or ends with a space, but a pasted one does.
			return typeof lhs === 'string' && lhs === (condition.field === 'from' ? value.trim() : value);
		case 'domainIs': {
			const domain = senderDomainOf(condition.value);
			return (
				condition.field === 'from' &&
				domain !== '' &&
				typeof lhs === 'string' &&
				emailDomain(lhs) === domain
			);
		}
		case 'matches': {
			if (typeof lhs !== 'string') return false;
			const re = compileRegex(condition.value ?? '');
			return re ? re.test(lhs) : false;
		}
		case 'greaterThan':
			return typeof lhs === 'number' && lhs > (condition.valueNumber ?? 0);
		case 'lessThan':
			return typeof lhs === 'number' && lhs < (condition.valueNumber ?? 0);
		case 'isTrue':
			return Boolean(lhs);
		default:
			return false;
	}
}

/**
 * Does one filter's condition group match? A condition on a header or a part of
 * the body that was not seen counts as no match: a filter acts only on what it
 * saw.
 *
 * The one place `matchType` is interpreted, so the delivery pipeline, the
 * dry-run preview and the run-on-existing-mail sweep can never disagree about
 * what a rule means. `matchType` absent is `all`, which is what every filter
 * written before the toggle meant.
 *
 * A filter with no conditions matches NOTHING — under `any` an empty group
 * would otherwise vacuously match every message in the mailbox.
 */
export function filterConditionsMatch(
	filter: Pick<Doc<'mailFilters'>, 'conditions' | 'matchType'>,
	message: EvalMessage
): boolean {
	return filterVerdict(filter, message) === true;
}

/** {@link filterConditionsMatch} for many filters over one message, whose body is prepared once. */
export function filterMatcher(
	message: EvalMessage
): (filter: Pick<Doc<'mailFilters'>, 'conditions' | 'matchType'>) => boolean {
	const fields = new MessageFields(message);
	return (filter) => fieldsVerdict(filter, fields) === true;
}

/**
 * {@link filterConditionsMatch} for a caller that can say "not known" or go and
 * read the rest: undefined when a header or a part of the body `message` lacks
 * decides.
 */
export function filterVerdict(
	filter: Pick<Doc<'mailFilters'>, 'conditions' | 'matchType'>,
	message: EvalMessage
): boolean | undefined {
	return fieldsVerdict(filter, new MessageFields(message));
}

function fieldsVerdict(
	filter: Pick<Doc<'mailFilters'>, 'conditions' | 'matchType'>,
	fields: MessageFields
): boolean | undefined {
	if (filter.conditions.length === 0) return false;
	// One condition settles the group: a hit under `any`, a miss under `all`.
	const settling = filter.matchType === 'any';
	let isUnknown = false;
	for (const condition of filter.conditions) {
		const verdict = conditionVerdict(condition, fields);
		if (verdict === settling) return settling;
		if (verdict === undefined) isUnknown = true;
	}
	return isUnknown ? undefined : !settling;
}

/**
 * Project a stored message row onto the evaluator's input.
 *
 * ASYNC because the inline body columns are SEALED at rest (E8b): matching a
 * `body:` condition against the sealed bytes would silently never fire, so the
 * row goes through `openStoredInlineBody` rather than being read directly (it
 * also finds the body in `mailMessageBodies`, where plan 3.2 moved it).
 *
 * The stored row has no raw headers (they live inside the .eml blob), so a
 * `header:` condition is not settled until an action has read them.
 *
 * Pass `filter` so a rule with no `body:` condition skips the body read: the
 * body sits in its own table (plan 3.2) and the dry-run preview walks 300 rows.
 */
export async function evalMessageFromRow(
	db: DatabaseReader,
	message: Pick<
		Doc<'mailMessages'>,
		| '_id'
		| 'fromAddress'
		| 'toAddresses'
		| 'ccAddresses'
		| 'subject'
		| 'snippet'
		| 'textBodyInline'
		| 'textBodyStorageId'
		| 'htmlBodyInline'
		| 'htmlBodyStorageId'
		| 'rawSize'
		| 'hasAttachments'
	>,
	filter?: Pick<Doc<'mailFilters'>, 'conditions'>
): Promise<EvalMessage> {
	const readsBody = filter === undefined || filter.conditions.some((c) => c.field === 'body');
	const body = readsBody
		? await openStoredInlineBody(db, message)
		: { text: undefined, html: undefined };
	const isBodyPartial = Boolean(message.textBodyStorageId ?? message.htmlBodyStorageId);
	return {
		from: message.fromAddress,
		to: message.toAddresses,
		cc: message.ccAddresses,
		subject: message.subject,
		// The snippet stands in for a body that is gone, never for one in a blob:
		// it is trimmed, stripped of its markup and cut within a word, so a hit in
		// it settles nothing about the body itself.
		bodyText: body.text ?? (isBodyPartial ? undefined : message.snippet),
		bodyHtml: body.html,
		isBodyPartial,
		size: message.rawSize,
		hasAttachment: message.hasAttachments,
	};
}

/**
 * Evaluate a filter list against an inbound message. Pure function — safe
 * to call from inside an internalMutation.
 */
export function evaluateFilters(filters: Doc<'mailFilters'>[], message: EvalMessage): EvalResult {
	const ordered = [...filters].filter((f) => f.isEnabled).sort((a, b) => a.priority - b.priority);

	const matched: Id<'mailFilters'>[] = [];
	const actions: EvalResultAction[] = [];
	let stopped = false;
	const fields = new MessageFields(message);

	for (const filter of ordered) {
		if (fieldsVerdict(filter, fields) !== true) continue;

		matched.push(filter._id);
		for (const action of filter.actions) {
			actions.push({
				type: action.type,
				folderId: action.folderId,
				labelId: action.labelId,
				forwardTo: action.forwardTo,
				sectionName: action.sectionName,
				hours: action.hours,
				filterId: filter._id,
				priority: filter.priority,
			});
		}
		if (filter.stopProcessing) {
			stopped = true;
			break;
		}
	}

	return { matchedFilterIds: matched, actions, stopped };
}
