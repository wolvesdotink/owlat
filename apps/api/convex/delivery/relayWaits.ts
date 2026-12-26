/**
 * Relay waits (module): that mail is waiting for a delivery provider, what for
 * and since when. The delivery page and a campaign's report show it, so a
 * used-up quota does not look like an outage.
 *
 * One row per provider and stream, not one per Send: a quota can hold a hundred
 * thousand Sends at once. A held Send moves the row's `retryAt`, so the row is
 * current exactly as long as some Send still waits for its next try.
 */

import type { DatabaseReader, MutationCtx } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import { isSendProviderKind, sendProviderCatalogEntry } from '../lib/sendProviders/catalog';
import type { MessageStream, RelayWaitReason } from '../lib/validators/relayWait';

/**
 * How long after its due time a retry may still be on its way through the send
 * queue. Until then the wait counts as unbroken.
 */
const RETRY_GRACE_MS = 5 * 60 * 1000;
/** Steps smaller than this are not worth a write on a row every held Send reads. */
const MIN_ADVANCE_MS = 60 * 1000;

const waitExpiresAt = (row: Pick<Doc<'relayWaits'>, 'retryAt'>): number =>
	row.retryAt + RETRY_GRACE_MS;

/** Note that a Send of `stream` is held for `providerType` until `retryAt`. */
export async function recordRelayWait(
	ctx: MutationCtx,
	wait: {
		readonly providerType: string;
		readonly stream: MessageStream;
		readonly reason: RelayWaitReason;
		readonly retryAt: number;
		readonly now: number;
	}
): Promise<void> {
	const { providerType, stream, retryAt, now } = wait;
	const row = await ctx.db
		.query('relayWaits')
		.withIndex('by_stream_and_provider_type', (q) =>
			q.eq('stream', stream).eq('providerType', providerType)
		)
		.first();
	if (!row) {
		await ctx.db.insert('relayWaits', {
			providerType,
			stream,
			reason: wait.reason,
			since: now,
			retryAt,
		});
		return;
	}
	const isUnbroken = now < waitExpiresAt(row);
	// The same account answers with both limits while its quota is used up, and
	// the quota is what the mail really waits for.
	const reason =
		isUnbroken && row.reason === 'quota' && wait.reason === 'rate' ? 'quota' : wait.reason;
	if (isUnbroken && reason === row.reason && retryAt < row.retryAt + MIN_ADVANCE_MS) return;
	await ctx.db.patch(row._id, {
		reason,
		since: isUnbroken ? row.since : now,
		retryAt: isUnbroken ? Math.max(row.retryAt, retryAt) : retryAt,
	});
}

/** A wait as the pages show it. */
export interface RelayWait {
	/** The provider's display name, or its stored kind when no catalog names it. */
	readonly provider: string;
	readonly reason: RelayWaitReason;
	readonly since: number;
	/** The wait is over at this time unless another Send is held first. */
	readonly expiresAt: number;
}

/** The waits in force for a stream, the longest first. */
export async function readRelayWaits(
	db: DatabaseReader,
	stream: MessageStream,
	now: number
): Promise<RelayWait[]> {
	const rows = await db
		.query('relayWaits')
		.withIndex('by_stream_and_provider_type', (q) => q.eq('stream', stream))
		.collect(); // bounded: one row per provider kind
	return rows
		.filter((row) => now < waitExpiresAt(row))
		.sort((a, b) => a.since - b.since)
		.map((row) => ({
			provider: isSendProviderKind(row.providerType)
				? sendProviderCatalogEntry(row.providerType).label
				: row.providerType,
			reason: row.reason,
			since: row.since,
			expiresAt: waitExpiresAt(row),
		}));
}
