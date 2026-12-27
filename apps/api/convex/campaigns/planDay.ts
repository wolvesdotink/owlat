/**
 * What a day of the multi-day plan has room for, as the walk's hop reads it from
 * the capacity it loaded and the day its job has stored: for the day as a whole
 * and for each mailbox provider that takes only part of it.
 *
 * PURE: `now` is a parameter.
 */

import type { Doc } from '../_generated/dataModel';
import type { ProviderShares } from '../delivery/providerShares';
import { utcDayKey } from '../lib/clock';
import { providerRoomToday, type ProviderMail, type ProviderRoom } from './providerRoom';

type Job = Doc<'campaignSendJobs'>;

/** What `sendPlanQueries.getSendPlanCapacity` answers with. */
export interface SendPlanCapacity {
	readonly plannedTotal: number | null;
	readonly isPlannedTotalLowerBound?: boolean;
	readonly isPlannedTotalCounted: boolean;
	/** What relays still take today, counted live (`capacityOfDay`). */
	readonly relayRoomToday?: number;
	/** This walk's part of the whole of today, before anything was sent. */
	readonly fullToday?: number;
	/** The mailbox providers that take only part of the day. Absent for none. */
	readonly providerShares?: ProviderShares;
	/** The campaign's mail still waiting from earlier days, when it was counted. */
	readonly carriedOver?: number;
	readonly carriedOverByProvider?: ProviderMail;
}

export type PlanCapacity = SendPlanCapacity & { readonly capacityByDay: readonly number[] };

/**
 * Count the audience on this hop? ONCE PER WALK: `plannedTotal === undefined`
 * alone would re-run the count on every hop of a walk whose count came back
 * counted-but-unusable, because that verdict writes no total by design.
 */
export function shouldCountAudience(job: Job): boolean {
	return job.plannedTotal === undefined && job.isPlannedTotalCountAttempted !== true;
}

/**
 * Is this the walk's first hop of a day? It counts the mail that is already
 * waiting to go out; the day's counter starts from that and carries it on.
 */
export function startsPlanDay(job: Job, now: number): boolean {
	return job.planDayKey !== utcDayKey(now);
}

/**
 * Has the walk still to learn how much of its mail waits for each provider? On
 * the first hop of a day, and when a provider is narrowed later in the day.
 */
export function needsProviderCount(
	job: Job,
	capacity: Pick<SendPlanCapacity, 'providerShares'>,
	now: number
): boolean {
	return (
		capacity.providerShares !== undefined &&
		job.variantMode !== 'ab_test' &&
		(startsPlanDay(job, now) || job.enqueuedTodayByProvider === undefined)
	);
}

/**
 * Today's part of the capacity, as `planTodaysSlice` meters it: what the day had
 * room for when it began.
 *
 * What is left of a relay's day, alone or together with a warm-up, falls with
 * every accepted message, this walk's own included. Taking the day's counter off
 * that as well would charge each message twice, so the day keeps the number it
 * started with. What is still taken now bounds it, for the other mail that uses the
 * account. That bound is the whole remainder and not this walk's share of it: the share also
 * shrinks when another campaign has merely sent more of its own part.
 *
 * The number only ever falls. When a limit drops during the day, the mail that
 * waits is not in the relay's count yet, so a start that stayed high would let
 * every hop queue one more remainder.
 */
export function capacityOfDay(
	job: Job,
	capacity: PlanCapacity,
	now: number
): { readonly byDay: readonly number[]; readonly planDayCapacity: number | undefined } {
	const [left, ...later] = capacity.capacityByDay;
	const { relayRoomToday } = capacity;
	if (left === undefined || relayRoomToday === undefined) {
		return { byDay: capacity.capacityByDay, planDayCapacity: undefined };
	}
	if (startsPlanDay(job, now)) return { byDay: capacity.capacityByDay, planDayCapacity: left };
	// The next day stands in for an answer without it. That fits a relay, whose days
	// are alike; a warm-up grows, so its next day would be too much for today. Without a
	// later day `left` is only the rest of this one.
	const fullDay = capacity.fullToday ?? later[0] ?? job.planDayCapacity ?? left;
	const today = Math.min(
		job.planDayCapacity ?? fullDay,
		fullDay,
		relayRoomToday + (job.enqueuedToday ?? 0)
	);
	return { byDay: [today, ...later], planDayCapacity: today };
}

/**
 * What the narrowed mailbox providers still take today, or `undefined` for none.
 * An A/B test phase never holds anyone back: its cohort is a random sample, and
 * without one provider's contacts the winner would be chosen from the others.
 */
export function providersOfDay(
	job: Job,
	capacity: PlanCapacity,
	capacityToday: number | undefined,
	now: number
): { readonly room: ProviderRoom; readonly mail: ProviderMail } | undefined {
	const { providerShares } = capacity;
	if (!providerShares || capacityToday === undefined || job.variantMode === 'ab_test') {
		return undefined;
	}
	const mail =
		(needsProviderCount(job, capacity, now)
			? capacity.carriedOverByProvider
			: job.enqueuedTodayByProvider) ?? {};
	return { room: providerRoomToday(providerShares, capacityToday, mail), mail };
}
