/**
 * Reactive MTA infrastructure health cache.
 *
 * Convex queries cannot fetch the MTA directly, so a short cron action polls
 * its public health endpoint and stores only non-secret operational signals on
 * the `mtaHealth` row of `instanceCounters`. Delivery queries can then include the same
 * worker, DNS, Redis, emergency, and per-IP SMTP readiness that operators see
 * at the source.
 */

import { isRecord } from '@owlat/shared/utils/guards';
import type { Infer } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { readInstanceCounter, writeInstanceCounter } from '../lib/instanceCounters';
import { getMtaBaseUrl } from '../mail/mtaClient';
import { mtaHealthSnapshotValidator } from '../schema/instance';
import { canSkipMtaHealthWrite } from './mtaHealthFreshness';
import { regenerateDomainsWithLostKeys } from './dkimKeyRecovery';

type Snapshot = Infer<typeof mtaHealthSnapshotValidator>;

/** The most held domains one snapshot keeps; the MTA reports at most this many. */
const MAX_HELD_SIGNING_DOMAINS = 20;

/**
 * The MTA's `dkimSigning.held` list, keeping only well-formed entries. Lenient
 * on purpose: a malformed entry is dropped rather than discarding the whole
 * snapshot, because the rest of it is still true.
 */
function parseHeldSigning(value: unknown): NonNullable<Snapshot['dkimSigningHeld']> {
	const held = isRecord(value) && Array.isArray(value['held']) ? value['held'] : [];
	const parsed: NonNullable<Snapshot['dkimSigningHeld']> = [];
	for (const entry of held) {
		if (
			isRecord(entry) &&
			typeof entry['domain'] === 'string' &&
			typeof entry['cause'] === 'string' &&
			typeof entry['since'] === 'number'
		) {
			parsed.push({ domain: entry['domain'], cause: entry['cause'], since: entry['since'] });
		}
		if (parsed.length === MAX_HELD_SIGNING_DOMAINS) break;
	}
	return parsed;
}

/** The waiting count and limit of one class of mail in the MTA's `queue.intake`. */
function parseIntake(value: unknown): { waiting: number; limit: number; isFull: boolean } | null {
	if (!isRecord(value)) return null;
	const { waiting, limit, isFull } = value;
	return typeof waiting === 'number' && typeof limit === 'number' && typeof isFull === 'boolean'
		? { waiting, limit, isFull }
		: null;
}

/** What the MTA's `queue` block says it refuses, or `undefined` while it takes everything. */
function parseFullQueue(value: unknown): Snapshot['fullQueue'] {
	if (!isRecord(value) || typeof value['waiting'] !== 'number') return undefined;
	const intake = isRecord(value['intake']) ? value['intake'] : {};
	const personal = parseIntake(intake['personal']);
	const transactional = parseIntake(intake['transactional']);
	const bulk = parseIntake(intake['bulk']);
	if (!personal || !transactional || !bulk) return undefined;
	const counts = { waiting: value['waiting'], bulkWaiting: bulk.waiting };
	if (personal.isFull) return { refuses: 'all', ...counts, limit: personal.limit };
	if (transactional.isFull) {
		return { refuses: 'transactional', ...counts, limit: transactional.limit };
	}
	if (bulk.isFull) return { refuses: 'bulk', ...counts, limit: bulk.limit };
	return undefined;
}

export function parseHealth(value: unknown, observedAt: number): Snapshot | null {
	if (!isRecord(value)) return null;
	const worker = isRecord(value['worker']) ? value['worker'] : null;
	const emergency = isRecord(value['emergency']) ? value['emergency'] : null;
	const smtp = isRecord(value['smtpOutbound']) ? value['smtpOutbound'] : null;
	const smtpTls = isRecord(value['smtpTls']) ? value['smtpTls'] : null;
	if (
		(value['status'] !== 'ok' && value['status'] !== 'degraded') ||
		(value['redis'] !== 'connected' && value['redis'] !== 'disconnected') ||
		typeof worker?.['alive'] !== 'boolean' ||
		(value['dns'] !== 'ok' && value['dns'] !== 'unreachable') ||
		typeof emergency?.['allIpsBlocked'] !== 'boolean' ||
		(smtp?.['status'] !== 'ok' && smtp?.['status'] !== 'degraded') ||
		typeof smtp['checkedAt'] !== 'number' ||
		!Array.isArray(smtp['ips'])
	) {
		return null;
	}
	if (
		smtpTls &&
		((smtpTls['status'] !== 'pass' &&
			smtpTls['status'] !== 'warn' &&
			smtpTls['status'] !== 'fail') ||
			typeof smtpTls['hostname'] !== 'string' ||
			typeof smtpTls['isHostnameMatched'] !== 'boolean' ||
			typeof smtpTls['checkedAt'] !== 'number')
	) {
		return null;
	}

	const ips: NonNullable<Snapshot['smtpOutbound']>['ips'] = [];
	for (const item of smtp['ips']) {
		if (!isRecord(item) || typeof item['ip'] !== 'string') return null;
		if (item['status'] !== 'ok' && item['status'] !== 'failed') return null;
		ips.push({
			ip: item['ip'],
			status: item['status'],
			...(typeof item['reason'] === 'string' ? { reason: item['reason'] } : {}),
			...(item['sourceBinding'] === 'bound' || item['sourceBinding'] === 'nat'
				? { sourceBinding: item['sourceBinding'] }
				: {}),
		});
	}

	const parsedTls: Snapshot['smtpTls'] | undefined = smtpTls
		? {
				status: smtpTls['status'] as 'pass' | 'warn' | 'fail',
				hostname: smtpTls['hostname'] as string,
				isHostnameMatched: smtpTls['isHostnameMatched'] as boolean,
				...(typeof smtpTls['validFrom'] === 'number' ? { validFrom: smtpTls['validFrom'] } : {}),
				...(typeof smtpTls['validTo'] === 'number' ? { validTo: smtpTls['validTo'] } : {}),
				...(typeof smtpTls['reason'] === 'string' ? { reason: smtpTls['reason'] } : {}),
				checkedAt: smtpTls['checkedAt'] as number,
			}
		: undefined;
	const dkimSigningHeld = parseHeldSigning(value['dkimSigning']);
	const fullQueue = parseFullQueue(value['queue']);
	return {
		status: value['status'],
		isRedisConnected: value['redis'] === 'connected',
		isWorkerAlive: worker['alive'],
		isDnsReachable: value['dns'] === 'ok',
		isAllIpsBlocked: emergency['allIpsBlocked'],
		smtpOutbound: { status: smtp['status'], checkedAt: smtp['checkedAt'], ips },
		...(parsedTls ? { smtpTls: parsedTls } : {}),
		...(dkimSigningHeld.length > 0 ? { dkimSigningHeld } : {}),
		...(fullQueue ? { fullQueue } : {}),
		observedAt,
	};
}

export const sync = internalAction({
	args: {},
	handler: async (ctx): Promise<void> => {
		// `/health` is unauthenticated, so the key is not required here.
		const baseUrl = getMtaBaseUrl();
		if (!baseUrl) return;

		const observedAt = Date.now();
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 5_000);
		let snapshot: Snapshot;
		try {
			const response = await fetch(`${baseUrl}/health`, {
				signal: ctrl.signal,
			});
			const parsed = response.ok ? parseHealth(await response.json(), observedAt) : null;
			snapshot = parsed ?? { status: 'unreachable', observedAt };
		} catch {
			snapshot = { status: 'unreachable', observedAt };
		} finally {
			clearTimeout(timer);
		}

		await ctx.runMutation(internal.delivery.mtaHealth.record, { snapshot });
	},
});

/** When the outage the stored snapshot belongs to began; undefined outside one. */
function outageStart(stored: Snapshot | undefined): number | undefined {
	return stored?.status === 'unreachable'
		? (stored.unreachableSince ?? stored.observedAt)
		: undefined;
}

export const record = internalMutation({
	args: { snapshot: mtaHealthSnapshotValidator },
	handler: async (ctx, args): Promise<void> => {
		// The snapshot has its own counter row (plan 2.4), so it no longer
		// re-runs feature-gated queries. A poll that only refreshed timestamps is
		// still not written until the stored snapshot needs a re-stamp (see
		// mtaHealthFreshness.ts): the Delivery surfaces subscribe to the row.
		// Before the skip below: a regeneration is idempotent (the domain leaves
		// `verified`), and a poll the skip drops can still be the first to report it.
		const regenerated = await regenerateDomainsWithLostKeys(ctx, args.snapshot);
		if (regenerated.length > 0) {
			console.warn(
				`[mtaHealth] DKIM key missing on the MTA; regenerating DNS records for ${regenerated.join(', ')}`
			);
		}
		const { mtaHealth: stored } = await readInstanceCounter(ctx.db, 'mtaHealth');
		if (canSkipMtaHealthWrite(stored, args.snapshot)) return;
		const mtaHealth =
			args.snapshot.status === 'unreachable'
				? { ...args.snapshot, unreachableSince: outageStart(stored) ?? args.snapshot.observedAt }
				: args.snapshot;
		await writeInstanceCounter(ctx, 'mtaHealth', { mtaHealth });
	},
});
