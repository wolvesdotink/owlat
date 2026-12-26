/**
 * ENGAGEMENT PASSES: how a send that takes several days reaches the most
 * engaged contacts of the WHOLE audience first.
 *
 * The walker reads the audience through an index whose order never changes
 * while it runs. An ordered walk goes over that index four times instead of
 * once, each time from the start: the first pass takes the contacts of the high
 * engagement band, the next ones lower the bar, and the last one has no bar.
 * Every pass leaves out the contacts that already have a send row.
 *
 * WHY EVERY ELIGIBLE CONTACT GETS THE MAIL ONCE, whatever the scores do:
 *   - Nobody is missed. The last pass is the plain walk: every member of the
 *     audience without a row. An earlier pass can only take someone sooner, so
 *     a score that moves changes a contact's day, never whether they are mailed.
 *   - Nobody is mailed twice. A send row is written in the transaction that
 *     enqueues the mail, and both the page read and the insert skip a contact
 *     that has one.
 * A cursor over an index sorted by score has neither property: a contact whose
 * score moves across the cursor is skipped or read twice.
 *
 * PURE: no clock, no database.
 */

import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import { ENGAGEMENT_BAND_CUTS } from '@owlat/shared/engagementBands';
import type { Infer } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import { normalizeEngagementScore } from '../delivery/workerEnvelope';
import { DAY_MS } from '../lib/constants';
import type { engagementPassValidator, heldBackValidator } from '../lib/validators/campaigns';
import { orderByEngagement, type RemainingRecipients } from './multiDaySendPlan';
import { holdBackFull, type ProviderRoom } from './providerRoom';

/** The pass an ordered walk is on, as its job row stores it. */
export type EngagementPass = Infer<typeof engagementPassValidator>;

const NEXT_PASS: Record<EngagementPass, EngagementPass | null> = {
	high: 'medium',
	medium: 'low',
	low: 'everyone',
	everyone: null,
};

/**
 * Candidates an ordered hop reads. Larger than what it may enqueue
 * (`SEND_PAGE_SIZE`), because most candidates of a pass are not taken, and
 * independent of the day's budget, because a page is kept until everyone it
 * offers has been taken (`takeOrderedPage`).
 */
export const ENGAGEMENT_PASS_PAGE_SIZE = 1_000;

/** Pages one hop reads while they offer nobody to its pass. */
export const ENGAGEMENT_PASS_READS_PER_HOP = 10;

/**
 * How long a double opt-in counts as engagement. A new contact has no opens to
 * be scored on, and starts in the low band.
 */
const RECENT_CONFIRMATION_MS = 30 * DAY_MS;

type WalkJob = Pick<Doc<'campaignSendJobs'>, 'engagementPass' | 'cursor' | 'variantMode'>;

/**
 * Which part of the walk has left contacts out because their mailbox provider had
 * no room that day (`providerRoom.ts`):
 *   - `earlier`: only a pass before this one. The walk still comes to them, so this
 *     is a note for the finish estimate and repeats nothing.
 *   - `in_pass`: the last pass, so far.
 *   - `pass_over`: a last pass that has ended. It starts again on the next day.
 */
export type HeldBack = Infer<typeof heldBackValidator>;

/**
 * The pass this hop reads, or `undefined` for a plain walk.
 *
 * Decided on the walk's first page and kept from then on, but for a provider that
 * is narrowed later (below). A walk is ordered when
 * a day budget applies and the audience is not known to fit in it. A count that
 * stopped early cannot say that it fits, so such an audience is ordered too.
 *
 * WHILE A PROVIDER IS NARROWED NO WALK IS PLAIN: a plain walk cannot come back for
 * a contact it left out. One that has already begun goes on as the last pass from
 * its cursor. Both read the same index, and everyone before the cursor has a row.
 *
 * An A/B TEST PHASE IS NEVER ORDERED: its cohort is a random sample of the
 * audience, and the winner is chosen from whoever was mailed when the test
 * ends. Ordered, that would be the most engaged part of the sample.
 */
export function engagementPassFor(
	job: WalkJob,
	remaining: RemainingRecipients,
	remainingToday: number | undefined,
	isAnyProviderNarrowed = false
): EngagementPass | undefined {
	if (job.engagementPass !== undefined) return job.engagementPass;
	if (job.variantMode === 'ab_test' || remainingToday === undefined) return undefined;
	const isPlain =
		job.cursor !== '' || (remaining.kind === 'exact' && remaining.count <= remainingToday);
	if (!isPlain) return 'high';
	return isAnyProviderNarrowed ? 'everyone' : undefined;
}

/**
 * May this pass take the contact?
 *
 * A contact without a usable score waits for the last pass, as in
 * `orderByEngagement`. The exception is a recent double opt-in, which counts as
 * medium: they have just asked for this mail. An import that vouches for older
 * consent (`doiAttestedSource`) is not one. `walkStartedAt` fixes the window for
 * the whole walk.
 */
export function isInEngagementPass(
	contact: Pick<
		Doc<'contacts'>,
		'engagementScore' | 'doiStatus' | 'doiConfirmedAt' | 'doiAttestedSource'
	>,
	pass: EngagementPass,
	walkStartedAt: number
): boolean {
	if (pass === 'everyone') return true;
	const score = normalizeEngagementScore(contact.engagementScore);
	if (score !== undefined && score >= ENGAGEMENT_BAND_CUTS[pass]) return true;
	return (
		pass !== 'high' &&
		contact.doiStatus === 'confirmed' &&
		contact.doiAttestedSource === undefined &&
		contact.doiConfirmedAt !== undefined &&
		contact.doiConfirmedAt >= walkStartedAt - RECENT_CONFIRMATION_MS
	);
}

/** Where the walk stands once a page is committed. `nextCursor: null` ends it. */
export interface PageAdvance {
	readonly nextCursor: string | null;
	readonly pageCandidates: number;
	readonly engagementPass?: EngagementPass;
	readonly heldBack?: HeldBack;
}

/**
 * Whom an ordered hop takes from the page it read, and where the walk goes next.
 *
 * MORE THAN `limit` ON OFFER: the hop takes the best of them and stays on the
 * page. The next read of the page leaves out the ones that got a row, so each
 * hop takes at least one and the page ends. `recipients` must therefore hold
 * only contacts the commit writes a row for.
 *
 * The end of the index ends the pass, and the walk only after the last pass. A
 * LOST AUDIENCE ends the walk on any pass: there is nobody left to resolve.
 *
 * Candidates are counted on the last pass, when the walk leaves the page. A
 * repeated last pass counts them again; the total is only read for an A/B test,
 * whose walk has no passes.
 *
 * HELD BACK: with `providers`, a contact whose provider is full today is left on
 * the page. An earlier pass only notes it, because the last one offers the contact
 * again. The last pass remembers it to its end, and then starts once more on the
 * next day, until it leaves nobody out.
 */
export function takeOrderedPage<
	T extends { readonly engagementScore?: number | undefined },
>(input: {
	readonly pass: EngagementPass;
	readonly cursor: string;
	readonly recipients: readonly T[];
	readonly page: {
		readonly nextCursor: string | null;
		readonly pageCandidates: number;
		readonly isAudienceLost?: true;
	};
	readonly limit: number;
	/** Set while a provider is narrowed. */
	readonly providers?: {
		readonly room: ProviderRoom;
		readonly of: (recipient: T) => DestinationProviderKey;
	};
	/** What the job has stored. */
	readonly heldBack?: HeldBack | undefined;
}): {
	readonly recipients: T[];
	readonly advance: PageAdvance & { readonly engagementPass: EngagementPass };
} {
	const { pass, page, limit, providers } = input;
	const wasHeldBack = input.heldBack === 'in_pass';
	const ordered = orderByEngagement(input.recipients);
	const { recipients, isHeldBack } = providers
		? holdBackFull(ordered, providers.room, providers.of)
		: { recipients: ordered, isHeldBack: false };
	const note: { heldBack?: HeldBack } = wasHeldBack
		? { heldBack: 'in_pass' }
		: isHeldBack || input.heldBack !== undefined
			? { heldBack: 'earlier' }
			: {};
	if (recipients.length > limit) {
		return {
			recipients: recipients.slice(0, limit),
			advance: {
				nextCursor: input.cursor,
				pageCandidates: 0,
				engagementPass: pass,
				...note,
			},
		};
	}
	const isRepeated = pass === 'everyone' && (wasHeldBack || isHeldBack);
	const next = page.isAudienceLost ? null : isRepeated ? pass : NEXT_PASS[pass];
	const isPassOver = page.nextCursor === null && next !== null;
	const isWalkOver = page.nextCursor === null && next === null;
	return {
		recipients,
		advance: {
			nextCursor: isPassOver ? '' : page.nextCursor,
			pageCandidates: pass === 'everyone' ? page.pageCandidates : 0,
			engagementPass: isPassOver ? next : pass,
			...(isWalkOver ? {} : isRepeated ? { heldBack: isPassOver ? 'pass_over' : 'in_pass' } : note),
		},
	};
}
