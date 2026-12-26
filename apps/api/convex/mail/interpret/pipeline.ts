/**
 * The pure core of an interpretation run: everything between the
 * load and the reducer that needs no Convex context and no model, so the run
 * (`run.ts`), the verifier (`verify.ts`) and the eval (`__eval__/runEval.ts`)
 * share it.
 *
 *   buildInterpretInput   load + segmentation → the prompt input
 *   (clamping of the model's strings lives in `clamp.ts`)
 *   verifyClaimsOf        which grounded claims the verifier must check
 *   toReduceResult        grounded + verified proposals → the reducer input
 *   runStatusOf           complete / partial, and why
 *
 * Isolate-safe.
 */

import type { SegmentedMessage } from '@owlat/shared/mailSegments';
import { normalizeEmail } from '@owlat/shared/address';
import type { AppLocale } from '@owlat/shared/appLocales';
import { factKeyString, type InterpretMode } from '@owlat/shared/threadBrief';
import { isConsequential } from '@owlat/shared/threadBriefRules';
import type { ParticipantRef } from '../../lib/validators/threadBrief';
import type { GroundedClaim, GroundingResult } from './ground';
import { quoteOccurrences } from './quoteMatch';
import {
	type InterpretFactProposal,
	type InterpretInput,
	type InterpretInputFact,
	type InterpretInputItem,
	type InterpretInputParticipant,
	type InterpretItemProposal,
	type InterpretOutput,
	type InterpretParticipantProposal,
	type InterpretTransitionProposal,
} from './schema';
import type {
	ReduceEvidence,
	ReduceFact,
	ReduceItem,
	ReduceResult,
	ReduceTransition,
} from './reduceInput';
import { resolveDue } from './dueDate';
import { isReplyExpectingIntent } from '../ai/replyIntent';
import { isMeetingRecap } from '../needsReplyHeuristic';

// ── Input ──────────────────────────────────────────────────────────────────

export function buildInterpretInput(args: {
	mode: InterpretMode;
	segmented: Pick<SegmentedMessage, 'canonicalText' | 'segments'>;
	sentAt: number;
	timezone: string;
	contentRevision: string;
	/** We wrote the message (a sent message or a team reply). */
	isOurs: boolean;
	participants: InterpretInputParticipant[];
	openItems: InterpretInputItem[];
	isItemsOverflow: boolean;
	currentFacts: InterpretInputFact[];
	isFactsOverflow: boolean;
	locales: AppLocale[];
}): InterpretInput {
	return {
		mode: args.mode,
		message: {
			segments: args.segmented.segments.map((s) => ({
				id: s.id,
				kind: s.kind,
				...(s.author ? { author: s.author } : {}),
				text: args.segmented.canonicalText.slice(s.start, s.end),
			})),
			sentAt: args.sentAt,
			timezone: args.timezone,
			sourceRevision: args.contentRevision,
			isOurs: args.isOurs,
		},
		participants: args.participants,
		openItems: args.openItems,
		itemsOverflow: args.isItemsOverflow,
		currentFacts: args.mode === 'brief' ? args.currentFacts : [],
		factsOverflow: args.mode === 'brief' && args.isFactsOverflow,
		locales: args.locales,
	};
}

// ── Participants and dates ─────────────────────────────────────────────────

/** A model participant proposal as a stored reference. Pure. */
export function resolveParticipant(
	proposal: InterpretParticipantProposal | null | undefined,
	participants: readonly InterpretInputParticipant[],
	ownAddresses: ReadonlySet<string>
): ParticipantRef {
	if (!proposal) return { isUs: false };
	const listed = proposal.ref ? participants.find((p) => p.ref === proposal.ref) : undefined;
	if (listed) {
		return {
			...(listed.email ? { email: listed.email } : {}),
			...(listed.name ? { name: listed.name } : {}),
			isUs: listed.isUs,
		};
	}
	const email =
		proposal.email && proposal.email.includes('@') ? normalizeEmail(proposal.email) : undefined;
	return {
		...(email ? { email } : {}),
		...(proposal.name ? { name: proposal.name } : {}),
		isUs: !!email && ownAddresses.has(email),
	};
}

/** Epoch ms of an ISO 8601 date or date-time, or undefined. Pure. */
export function parseIsoMs(iso: string | null | undefined): number | undefined {
	if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso.trim())) return undefined;
	const ms = Date.parse(iso.trim());
	return Number.isFinite(ms) ? ms : undefined;
}

// ── Verification ───────────────────────────────────────────────────────────

/** One claim the verifier checks against its quotes. */
export interface VerifyClaim {
	/** `item:<i>`, `transition:<i>` or `fact:<i>` (index into the grounded lists). */
	id: string;
	statement: string;
	quotes: string[];
}

export type VerifyVerdict = 'supported' | 'unsupported' | 'unclear';

/** The claim's quotes; for a mixed claim only its FRESH quotes, which must carry it alone. */
function quotesOf(claim: GroundedClaim<unknown>, canonicalText: string): string[] {
	const evidence = claim.isMixed
		? claim.evidence.filter((e) => e.segmentKind === 'fresh')
		: claim.evidence;
	return evidence.map((e) => canonicalText.slice(e.start, e.end));
}

/** A tracked claim: grounding found no proposal, or the fresh quotes alone verified it. */
function isTracked(g: GroundedClaim<unknown>, verdict: VerifyVerdict | undefined): boolean {
	return !g.proposal || (g.isMixed === true && verdict === 'supported');
}

function partyLabel(party: { email?: string; name?: string; isUs: boolean }): string {
	if (party.isUs) return 'the reader';
	return party.name ?? party.email ?? 'an unclear person';
}

/**
 * The claims sent to the verifier: consequential items and items the
 * reader owns (ownership, deadlines), closing transitions, and fact
 * supersessions. Pure.
 */
export function verifyClaimsOf(
	grounding: Pick<GroundingResult<InterpretOutput>, 'items' | 'transitions' | 'facts'>,
	canonicalText: string,
	context: {
		participants: readonly InterpretInputParticipant[];
		/** The mailbox's (or inbox's) own addresses: the same "us" the reducer stores. */
		ownAddresses: ReadonlySet<string>;
		itemText: (itemId: string) => string | undefined;
		factText: (factId: string) => string | undefined;
	}
): VerifyClaim[] {
	const claims: VerifyClaim[] = [];
	for (const [i, g] of grounding.items.entries()) {
		const item = g.claim as InterpretItemProposal;
		// One resolver for ownership here and in storage (toReduceResult).
		const responsible = resolveParticipant(
			item.responsible,
			context.participants,
			context.ownAddresses
		);
		// A forwarded/signature/disclaimer-only proposal stays a proposal whatever a
		// verifier says; a mixed claim is always checked, on its fresh quotes.
		if (g.proposal && !g.isMixed) continue;
		if (!g.isMixed && !isConsequential(item) && !responsible.isUs) continue;
		const due = item.due ? ` by ${item.due.phrase}` : '';
		const amount = item.amount ? ` (${item.amount.value} ${item.amount.currency})` : '';
		claims.push({
			id: `item:${i}`,
			statement:
				`${partyLabel(responsible)} is asked or committed to: ` +
				`${item.assertion}${amount}${due}`,
			quotes: quotesOf(g, canonicalText),
		});
	}
	for (const [i, g] of grounding.transitions.entries()) {
		const t = g.claim as InterpretTransitionProposal;
		if (g.proposal && !g.isMixed) continue;
		const isClosing = !!t.to && ['done', 'declined', 'superseded'].includes(t.to);
		if (!isClosing && !g.isMixed) continue;
		// A listed item by its text; an obligation not seen yet by its `about`.
		const text = t.itemId ? context.itemText(t.itemId) : (t.about ?? undefined);
		if (!text) continue;
		const verb =
			t.to === 'done'
				? 'has been done'
				: t.to === 'declined'
					? 'has been declined'
					: t.to === 'superseded'
						? 'has been replaced by something else'
						: t.to === 'open'
							? 'is open again'
							: `has been ${t.disposition ?? 'answered'}`;
		claims.push({
			id: `transition:${i}`,
			statement: `"${text}" ${verb}.`,
			quotes: quotesOf(g, canonicalText),
		});
	}
	for (const [i, g] of (grounding.facts ?? []).entries()) {
		const f = g.claim as InterpretFactProposal;
		if (!f.supersedes) continue;
		const old = context.factText(f.supersedes);
		if (!old) continue;
		claims.push({
			id: `fact:${i}`,
			statement: `"${f.assertion}" replaces the earlier "${old}".`,
			quotes: quotesOf(g, canonicalText),
		});
	}
	return claims;
}

// ── Reducer input ──────────────────────────────────────────────────────────

function evidenceOf(claim: GroundedClaim<unknown>, canonicalText: string): ReduceEvidence[] {
	return claim.evidence.map((e) => {
		const { occurrence, total } = quoteOccurrences(canonicalText, e.start, e.end);
		return {
			segmentId: e.segmentId,
			start: e.start,
			end: e.end,
			quote: canonicalText.slice(e.start, e.end),
			occurrence,
			occurrenceCount: total,
		};
	});
}

export interface ToReduceOptions {
	mode: InterpretMode;
	canonicalText: string;
	participants: readonly InterpretInputParticipant[];
	ownAddresses: ReadonlySet<string>;
	timezone: string;
	/** The message date: deadlines resolve relative to it (dueDate.ts). */
	sentAt: number;
	/** Verifier verdicts by claim id; a claim absent here was not checked. */
	verdicts: ReadonlyMap<string, VerifyVerdict>;
	/** Claim ids that were sent to the verifier. */
	checked: ReadonlySet<string>;
	latestSuppressed?: 'short' | 'security';
	/** We wrote the message (a sent message or a team reply). */
	isOurs?: boolean;
	subject?: string;
}

/** Grounded + verified proposals → the reducer input. Pure. */
export function toReduceResult(
	output: InterpretOutput,
	grounding: GroundingResult<InterpretOutput>,
	opts: ToReduceOptions
): ReduceResult {
	let verifyDropped = 0;
	const party = (p: InterpretParticipantProposal | null | undefined) =>
		resolveParticipant(p, opts.participants, opts.ownAddresses);

	// A message of ours that expects nothing back (an answer, an approval,
	// thanks) leaves no one owing us anything: an item it names for someone
	// else would turn into a "you're waiting on them" nudge for a conversation
	// we closed. Our own promises in it stay, and so do its transitions.
	const isClosingOurs = opts.isOurs === true && !isReplyExpectingIntent(output.replyIntent);

	// Meeting notes list what was agreed, and the reader was most likely there.
	// Their action items are suggestions to pick from, not work the mail hands out.
	const isRecap =
		opts.isOurs !== true &&
		isMeetingRecap({
			fromAddress: opts.participants.find((p) => p.role === 'from')?.email,
			subject: opts.subject,
			isInformational: output.replyIntent === 'informational_update',
		});

	const items: ReduceItem[] = [];
	for (const [i, g] of grounding.items.entries()) {
		const p = g.claim as InterpretItemProposal;
		const id = `item:${i}`;
		const responsible = party(p.responsible);
		if (isClosingOurs && !responsible.isUs) continue;
		const verdict = opts.verdicts.get(id);
		const tracked = isTracked(g, verdict);
		// A proposal is never dropped by a verdict: it stays for the reader to confirm.
		if (tracked && verdict === 'unsupported') {
			verifyDropped++;
			continue;
		}
		// The deadline is read from its phrase, never taken from the model's timestamp.
		const due = p.due ? resolveDue(p.due.phrase, opts.sentAt, opts.timezone) : undefined;
		items.push({
			...(p.matchItemId ? { matchItemId: p.matchItemId } : {}),
			intent: p.intent,
			facets: [...new Set(p.facets)],
			...(p.consequences ? { consequences: [...new Set(p.consequences)] } : {}),
			assertion: p.assertion,
			display: { en: p.display.en, de: p.display.de },
			requester: party(p.requester),
			responsible,
			...(p.beneficiary ? { beneficiary: party(p.beneficiary) } : {}),
			...(p.due
				? {
						due: {
							phrase: p.due.phrase,
							...(due?.at !== undefined ? { at: due.at, tz: opts.timezone } : {}),
							isAmbiguous: due?.isAmbiguous ?? true,
							...(p.due.condition ? { condition: p.due.condition } : {}),
						},
					}
				: {}),
			...(p.amount && Number.isFinite(p.amount.value)
				? {
						amount: {
							value: p.amount.value,
							currency: p.amount.currency.toUpperCase().slice(0, 3),
						},
					}
				: {}),
			...(p.options && p.options.length > 0 ? { options: p.options } : {}),
			evidence: evidenceOf(g, opts.canonicalText),
			// Forwarded-, signature- or disclaimer-only items, and mixed ones whose
			// fresh quotes did not verify, are proposals (ground.ts).
			verify:
				!tracked || isRecap
					? 'proposal'
					: !opts.checked.has(id)
						? 'na'
						: verdict === 'supported'
							? 'passed'
							: 'proposal',
			isReviewNeeded: g.needsReview,
		});
	}

	const transitions: ReduceTransition[] = [];
	for (const [i, g] of grounding.transitions.entries()) {
		const t = g.claim as InterpretTransitionProposal;
		const id = `transition:${i}`;
		const verdict = opts.verdicts.get(id);
		// A proposal transition (forwarded-only, or mixed without fresh support)
		// never reaches the reducer: no status and no disposition change (ground.ts).
		if (!isTracked(g, verdict)) {
			verifyDropped++;
			continue;
		}
		if (opts.checked.has(id) && verdict !== 'supported') verifyDropped++;
		if (!t.itemId && !t.about) continue;
		transitions.push({
			...(t.itemId ? { itemId: t.itemId } : {}),
			...(!t.itemId && t.about ? { about: t.about } : {}),
			...(t.to ? { to: t.to } : {}),
			...(t.disposition ? { disposition: t.disposition } : {}),
			evidence: evidenceOf(g, opts.canonicalText),
			isVerified: verdict === 'supported',
			isReviewNeeded: g.needsReview,
		});
	}

	const result: ReduceResult = {
		items,
		transitions,
		replyIntent: output.replyIntent,
		urgency: output.urgency,
		...(output.meetingIntent
			? {
					meetingIntent: {
						isScheduling: output.meetingIntent.isScheduling,
						proposedTimes: output.meetingIntent.proposedTimes,
						...(output.meetingIntent.topic ? { topic: output.meetingIntent.topic } : {}),
					},
				}
			: {}),
		dropped: { grounding: grounding.rejected.length, verify: 0 },
	};

	if (opts.mode === 'brief' && output.mode === 'brief') {
		if (output.exactWording?.isRequired) {
			const reason = output.exactWording.reason;
			result.exactWording = reason ? { reason } : {};
		}
		if (opts.latestSuppressed) {
			result.latestSuppressed = opts.latestSuppressed;
		} else {
			const lines = (locale: 'en' | 'de') =>
				(grounding.latest?.[locale] ?? []).map((g) => ({
					text: (g.claim as { text: string }).text,
					evidence: evidenceOf(g, opts.canonicalText),
					isReviewNeeded: g.needsReview,
				}));
			result.latest = { en: lines('en'), de: lines('de') };
		}
		const facts: ReduceFact[] = [];
		for (const [i, g] of (grounding.facts ?? []).entries()) {
			const f = g.claim as InterpretFactProposal;
			const id = `fact:${i}`;
			const value = factValueOf(f.value);
			facts.push({
				...(f.matchFactId ? { matchFactId: f.matchFactId } : {}),
				key: factKeyString({
					entity: f.key.entity,
					attribute: f.key.attribute,
					context: f.key.context,
				}),
				assertion: f.assertion,
				display: { en: f.display.en, de: f.display.de },
				...(value ? { value } : {}),
				evidence: evidenceOf(g, opts.canonicalText),
				...(f.supersedes ? { supersedes: f.supersedes } : {}),
				...(f.conflictsWith ? { conflictsWith: f.conflictsWith } : {}),
				isVerified: opts.verdicts.get(id) === 'supported',
				isReviewNeeded: g.needsReview,
			});
		}
		result.facts = facts;
	}
	result.dropped.verify = verifyDropped;
	return result;
}

function factValueOf(value: InterpretFactProposal['value']): ReduceFact['value'] {
	if (!value) return undefined;
	if (value.kind === 'date') {
		const at = parseIsoMs(value.at);
		return at === undefined ? undefined : { kind: 'date', at };
	}
	if (value.kind === 'money') {
		return Number.isFinite(value.value)
			? { kind: 'money', value: value.value, currency: value.currency.toUpperCase().slice(0, 3) }
			: undefined;
	}
	return value.text.trim() ? { kind: value.kind, text: value.text } : undefined;
}

// ── Status ─────────────────────────────────────────────────────────────────

/**
 * Whether the run read everything it should have: `partial` when grounding
 * found a gap, the model or the prompt overflowed, a segment was cut, a
 * verification call failed, a claim went unverified (too long to send, past
 * the per-message cap, or no decision provider to ask), or only part of the
 * body could be read. Pure.
 */
export function runStatusOf(input: {
	grounding: Pick<GroundingResult<InterpretOutput>, 'coverage'>;
	output: Pick<InterpretOutput, 'coverage'>;
	isItemsOverflow: boolean;
	isFactsOverflow: boolean;
	truncatedSegmentIds: readonly string[];
	isVerifyIncomplete: boolean;
	/** Some claims were too long to send to the verifier: unverified, never retried. */
	isVerifyUnsendable?: boolean;
	/** Claims past the per-message verify cap were not checked: unverified, never retried. */
	isVerifyCapped?: boolean;
	/** Claim checks are enforced and the decision provider cannot answer: never retried. */
	isVerifyUnavailable?: boolean;
	/** Scoping could not load the whole body (an excerpt stood in). */
	isBodyIncomplete?: boolean;
	/** The body ran past the hidden-content scanner's cap (its tail was not read). */
	isBodyTruncated?: boolean;
}): { status: 'complete' | 'partial'; errorCode?: string } {
	if (input.isBodyTruncated) return { status: 'partial', errorCode: 'overflow' };
	if (input.isBodyIncomplete) return { status: 'partial', errorCode: 'body_unavailable' };
	if (
		input.output.coverage.overflow ||
		input.isItemsOverflow ||
		input.isFactsOverflow ||
		input.truncatedSegmentIds.length > 0 ||
		input.grounding.coverage.gaps.includes('overflow')
	) {
		return { status: 'partial', errorCode: 'overflow' };
	}
	if (!input.grounding.coverage.complete) return { status: 'partial', errorCode: 'grounding' };
	// A transient verifier failure is retried; it wins over unsendable claims.
	if (input.isVerifyIncomplete) return { status: 'partial', errorCode: 'verify' };
	if (input.isVerifyUnsendable) return { status: 'partial', errorCode: 'verify_unsendable' };
	// A claim the cap or an unavailable provider left unverified is never applied,
	// and `partial` holds auto-send for a person; a retry would only repeat it.
	if (input.isVerifyUnavailable) return { status: 'partial', errorCode: 'verify_unavailable' };
	if (input.isVerifyCapped) return { status: 'partial', errorCode: 'verify_capped' };
	return { status: 'complete' };
}
