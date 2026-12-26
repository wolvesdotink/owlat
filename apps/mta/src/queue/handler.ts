/**
 * Main Worker Job Handler — GroupMQ adapter for the **Dispatch attempt**.
 *
 * Reads top-to-bottom as the lifecycle of one attempt:
 *   pipeline → send → outcome → effects → defer disposition.
 *
 * Defer disposition is the only GroupMQ-coupling primitive in the dispatch
 * path; the Dispatch pipeline and Dispatch outcome modules never throw and
 * never touch the queue — they return data.
 *
 * Defers are NOT thrown back at GroupMQ's worker. GroupMQ's worker ignores the
 * per-category delay we compute and counts every throw against `maxAttempts`,
 * which dead-letters a warming-capped or greylisted message after ~5 defers.
 * Instead, this handler re-enqueues the job itself with the *computed* delay
 * (greylist 300s, rate-limit 900s, warming-cap, breaker-cooldown, …) and
 * returns normally, so a defer never burns a delivery attempt. Two things stop
 * a ladder: the max-message-age cap (RFC 5321 §4.5.4.1), measured from the
 * first enqueue so it survives re-queues, and the per-message successor budget
 * (`deferBudget.ts`) that catches a ladder advancing faster than the delays it
 * asked for — the age cap alone bounds a ladder in time but not in count.
 *
 * See CONTEXT.md's MTA dispatch section.
 */

import type Redis from 'ioredis';
import type { Queue, ReservedJob } from 'groupmq';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import type { EmailJob } from '../types.js';
import type { MtaConfig } from '../config.js';
import { extractDomain, buildGroupKey } from './groups.js';
import { extractDomainOrNull } from '@owlat/shared';
import { recordWorkerHeartbeat } from '../routes/health.js';
import { logEventBindings, type LogEventFields } from '@owlat/shared/logEvent';
import { jobLogger, logger } from '../monitoring/logger.js';
import { fireAndForget } from '../lib/fireAndForget.js';
import { runPipeline } from '../dispatch/pipeline.js';
import { mainPipeline } from '../dispatch/phases/index.js';
import type { DispatchOutcome } from '../dispatch/outcome.js';
import { applyEffects } from '../dispatch/effects.js';
import type { AttemptCtx, BasePhaseCtx } from '../dispatch/types.js';
import { isIpEligibilityLeaseValid } from '../scaling/ipPool.js';
import { resolveDestinationSnapshot } from '../smtp/destinationProvider.js';
import { recordFeedbackProvenance } from '../bounce/feedbackProvenance.js';
import { promoteIntakeReceipt } from '../routes/sendReceipt.js';
import {
	handoffDeferredJob,
	promoteDeferredHandoff,
	resumeDeferredHandoff,
} from './deferHandoff.js';
import {
	boundedDeferDelayMs,
	messageAgeMs,
	messageExpiresAt,
	withJitter,
	type DeferKind,
} from './deferPolicy.js';
import {
	runSmtpSecondaryEffect,
	markSmtpEffectsApplied,
	readSmtpOutcome,
} from './smtpOutcomeJournal.js';
import { resumeJournaledSmtpAttempt, runJournaledSmtpAttempt } from './journaledSmtpAttempt.js';
import { releaseRoutingReservations } from './routingReservations.js';
import { handoffRoutingReentry, resumeRoutingReentryHandoff } from './routingReentryHandoff.js';
import {
	emitContentMissing,
	emitExpiredBounce,
	emitRunawayDeferBounce,
	handleDrop,
} from './nonDeliveryOutcomes.js';
import { ContentMissingError, releaseJobContent } from './contentStore.js';
import { claimDeferSuccessor } from './deferBudget.js';
import { dispatchOutcomeCause } from '../intelligence/bounceCause.js';
import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import { DkimSignatureUnavailableError } from '../smtp/dkim.js';
import { DKIM_HOLD_RETRY_DELAY_MS, recordDkimSigningHold } from '../smtp/dkimSigningHold.js';
import { dkimHoldReason } from '../dispatch/phases/dkimSignature.js';

/**
 * Process a single email job through the Dispatch pipeline + Dispatch
 * outcome reducer.
 *
 * Resolves normally for every disposition (delivered, dropped, deferred, or
 * expired) — it never throws a defer back at GroupMQ. Deferred jobs are
 * re-enqueued onto `queue` with the computed delay; expired jobs emit a
 * terminal bounce.
 */
export async function handleEmailJob(
	job: ReservedJob<EmailJob>,
	queue: Queue<EmailJob>,
	redis: Redis,
	config: MtaConfig
): Promise<void> {
	const data = job.data;
	const deps = { redis, config };
	const log = jobLogger(data);
	// This durable CAS closes the route-side queue.add/receipt gap before the
	// worker can perform SMTP or reach a GroupMQ-completable terminal path.
	await promoteIntakeReceipt(redis, data);
	const journalJobId = String(job.id);
	const priorSmtpOutcome = await readSmtpOutcome(redis, journalJobId, data.messageId);
	if (priorSmtpOutcome?.entry.state === 'effects_applied') return;
	if (priorSmtpOutcome) {
		const replay = await resumeJournaledSmtpAttempt(redis, priorSmtpOutcome, data);
		if (replay.kind === 'effects_applied') return;
		if (replay.kind === 'completed') {
			await applyCompletedAttempt(replay.journal, job, queue, deps);
			return;
		}
	}
	// Resume before promote. Once this job has durably handed off, its chain slot
	// holds the SUCCESSOR's receipt rather than its own, so a redelivery has to
	// take the resume exit first — reading for its own receipt there would find
	// an advanced chain and mistake it for a missing one.
	if (await resumeDeferredHandoff(redis, queue, job.id, data)) {
		return;
	}
	await promoteDeferredHandoff(redis, data);
	// Ownership may already have moved back to Convex routing on an earlier run
	// of this job. Re-entering dispatch here would send a message the successor
	// is also sending. Only a governed job can own a re-entry receipt.
	if (data.routingReentryToken && (await resumeRoutingReentryHandoff(String(job.id), data, deps))) {
		return;
	}
	const domain = extractDomain(data.to);
	const destination = await resolveDestinationSnapshot(redis, domain, { config });
	const { providerKey } = destination;
	// extractDomainOrNull unwraps a "Name <addr>" From (a raw split would keep
	// the trailing `>`); undefined when no address is present.
	const fromDomain = extractDomainOrNull(data.from) ?? undefined;

	log.debug({ to: data.to, domain, pool: data.ipPool }, 'Processing email job');

	void fireAndForget(recordWorkerHeartbeat(redis, config.serverId), logger, 'worker_heartbeat');

	// Checked before every attempt, not only on a deferral: a message can also
	// pass its deadline while it waits its turn. The age limit alone still allows
	// the attempt that is due.
	if (data.deliverBy !== undefined && Date.now() >= data.deliverBy) {
		await emitExpiredBounce(
			job,
			deps,
			domain,
			providerKey,
			messageAgeMs(job, Date.now()),
			'Its delivery deadline passed while it waited',
			'sender'
		);
		return;
	}

	const baseCtx: BasePhaseCtx = {
		job: data,
		domain,
		destination,
		fromDomain,
	};

	const piped = await runPipeline(deps, mainPipeline, baseCtx);

	if (piped.kind === 'drop') {
		await handleDrop(piped, data, deps, {
			domain,
			providerKey,
			droppedAt: data.firstEnqueuedAt ?? job.timestamp,
		});
		return;
	}

	if (piped.kind === 'routing_reentry') {
		await handoffRoutingReentry(data, deps, piped.reentryReason, String(job.id));
		return;
	}

	if (piped.kind === 'defer') {
		await disposeDefer(
			job,
			queue,
			deps,
			domain,
			providerKey,
			'self_throttle',
			piped.delayMs,
			piped.reason,
			piped.bounceCause ?? 'sender'
		);
		return;
	}
	const eligibilityLease = {
		ip: piped.ctx.ip,
		eligibilityGeneration: piped.ctx.eligibilityGeneration,
	};
	if (!(await isIpEligibilityLeaseValid(redis, eligibilityLease))) {
		if (data.routingReentryToken) {
			// The pipeline may have renewed the warming reservation, on its own copy.
			await handoffRoutingReentry(piped.ctx.job, deps, 'routing_lease_stale', String(job.id));
			return;
		}
		await disposeDefer(
			job,
			queue,
			deps,
			domain,
			providerKey,
			'self_throttle',
			60_000,
			'Selected outbound IP became ineligible before SMTP',
			'sender'
		);
		return;
	}

	const startTime = Date.now();
	try {
		await recordFeedbackProvenance(redis, data);
	} catch (err) {
		log.warn({ err }, 'Delayed-feedback provenance unavailable — deferring before SMTP');
		await disposeDefer(
			job,
			queue,
			deps,
			domain,
			providerKey,
			'self_throttle',
			60_000,
			'Delayed-feedback provenance persistence failed',
			'sender'
		);
		return;
	}
	let smtpAttempt: Awaited<ReturnType<typeof runJournaledSmtpAttempt>>;
	try {
		smtpAttempt = await runJournaledSmtpAttempt({
			redis,
			config,
			jobId: journalJobId,
			job: piped.ctx.job,
			attempt: piped.ctx,
			eligibilityLease,
			startedAt: startTime,
		});
	} catch (error) {
		if (error instanceof ContentMissingError) {
			await emitContentMissing(job, deps, domain, providerKey);
			return;
		}
		// Compose refused to build the bytes before any connection opened, and the
		// journal released its pre-DATA reservation: nothing left, so the message
		// waits for its key exactly as the pipeline's DKIM phase would hold it.
		if (!(error instanceof DkimSignatureUnavailableError)) throw error;
		await recordDkimSigningHold(redis, error.domain, error.reason);
		await disposeDefer(
			job,
			queue,
			deps,
			domain,
			providerKey,
			'self_throttle',
			DKIM_HOLD_RETRY_DELAY_MS,
			dkimHoldReason(error.domain, error.reason),
			'sender'
		);
		return;
	}
	if (smtpAttempt.kind === 'capacity') {
		await disposeDefer(
			job,
			queue,
			deps,
			domain,
			providerKey,
			'self_throttle',
			60_000,
			'SMTP outcome journal is at capacity',
			'sender'
		);
		return;
	}
	if (smtpAttempt.kind === 'retry_pre_data') {
		throw new Error('SMTP pre-DATA journal replay was not reacquired');
	}
	if (smtpAttempt.kind === 'effects_applied') return;
	await applyCompletedAttempt(smtpAttempt.journal, job, queue, deps);
}

type CompletedAttemptJournal = Extract<
	Awaited<ReturnType<typeof runJournaledSmtpAttempt>>,
	{ kind: 'completed' }
>['journal'];

/** Apply the exact reduction captured beside the irreversible SMTP result. */
async function applyCompletedAttempt(
	completed: CompletedAttemptJournal,
	job: ReservedJob<EmailJob>,
	queue: Queue<EmailJob>,
	deps: { redis: Redis; config: MtaConfig }
): Promise<void> {
	const { attempt, durationMs, outcome, reduction } = completed.entry;
	const attemptCtx: AttemptCtx = { ...attempt, job: job.data, durationMs };

	await applyEffects(reduction.effects, deps, {
		runSecondary: (effectIdentity, apply) =>
			runSmtpSecondaryEffect(deps.redis, completed.entry, completed.raw, effectIdentity, apply),
	});
	logOutcome(outcome, job.data, attemptCtx);

	if (reduction.defer) {
		// If the first effect pass durably handed off a successor but lost the
		// journal-terminalization response, reconcile that exact successor before
		// re-evaluating message age or jitter on replay.
		if (!(await resumeDeferredHandoff(deps.redis, queue, job.id, job.data))) {
			await disposeDefer(
				job,
				queue,
				deps,
				attempt.domain,
				attempt.destination.providerKey,
				outcome.kind === 'held' ? 'self_throttle' : 'remote_4xx',
				reduction.defer.delayMs,
				reduction.defer.reason,
				dispatchOutcomeCause(outcome),
				reduction.defer.refusalReported
			);
		}
	} else if (job.data.deliveryDomain === 'member_test') {
		// Test outcomes do not report breaker/warming consumption, so release any
		// authenticated reservation/probe instead of leaving persistent capacity.
		await releaseRoutingReservations(job.data, deps);
	}
	// A deferred message goes on in its successor, which sends the same content.
	// Released before the journal closes: a replay needs only the journal, and
	// after it closes there is none.
	if (!reduction.defer) await releaseJobContent(deps.redis, job.data);
	await markSmtpEffectsApplied(deps.redis, completed.entry, completed.raw, {
		now: Date.now(),
	});
}

/**
 * Disposition for a deferred attempt.
 *
 * If the message has not expired (`messageExpiresAt`), re-enqueue it onto the
 * same group with the *computed* (jittered) delay — this honours the
 * per-category retry delay (greylist/rate-limit/breaker/warming) that
 * GroupMQ's static backoff would otherwise discard, and crucially does NOT
 * consume a delivery attempt.
 *
 * Past that, give up: emit a terminal expired-bounce (delivery log +
 * Convex notification) and let the job complete so it leaves the queue. The
 * bounce carries `bounceCause`, the cause of the deferral that hit the limit, so
 * a receiver still refusing our sending identity, or a hold of our own, leaves
 * the recipient alone. Every caller names it: a hold that defaulted to the
 * recipient would count our own warm-up cap or breaker against the address.
 */
async function disposeDefer(
	job: ReservedJob<EmailJob>,
	queue: Queue<EmailJob>,
	deps: { redis: Redis; config: MtaConfig },
	domain: string,
	providerKey: DestinationProviderKey,
	kind: DeferKind,
	delayMs: number,
	reason: string,
	bounceCause: BounceCause,
	refusalReported?: true
): Promise<void> {
	const data = job.data;
	const now = Date.now();
	const ageMs = messageAgeMs(job, now);
	const expiresAt = messageExpiresAt(job, deps.config.maxMessageAgeMs);

	if (now >= expiresAt) {
		await emitExpiredBounce(job, deps, domain, providerKey, ageMs, reason, bounceCause);
		return;
	}

	// The age cap bounds the ladder in time but not in count, and a defer costs
	// no delivery attempt, so nothing else stops a ladder that advances faster
	// than the delays it asks for. Count the rung before minting it.
	const budget = await claimDeferSuccessor(deps.redis, data.messageId);
	if (!budget.granted) {
		await emitRunawayDeferBounce(job, deps, domain, providerKey, budget.spent, reason, bounceCause);
		return;
	}

	// Bound AFTER jitter: jitter can add 15%, which is exactly the margin that
	// would otherwise push a deadline-hugging rung past the receipt's TTL.
	const requestedDelay = withJitter(delayMs);
	const delay = boundedDeferDelayMs(requestedDelay, expiresAt - now);
	const requeued: EmailJob = {
		...data,
		firstEnqueuedAt: data.firstEnqueuedAt ?? job.timestamp,
		...(kind === 'remote_4xx' ? { remoteDeferrals: (data.remoteDeferrals ?? 0) + 1 } : {}),
		...(refusalReported ? { refusalReported } : {}),
	};

	await handoffDeferredJob(
		deps.redis,
		queue,
		job.id,
		requeued,
		buildGroupKey(data.ipPool, domain, data.queueLane),
		delay
	);

	jobLogger(data).info(
		{
			to: data.to,
			domain,
			kind,
			delay,
			// Present ONLY when the bound actually moved the wait — because the
			// message would have expired first, or because the requested delay
			// was not a readable interval at all.
			...(requestedDelay === delay ? {} : { requestedDelay }),
			reason,
		},
		`Deferred (${kind}) — re-enqueued in ${delay}ms (no attempt consumed)`
	);
}

/**
 * One `mta.delivery.outcome` line per SMTP attempt, on the job's child logger
 * (`orgId` / `messageId` / `workAttemptId` / `correlationId` bound). The record
 * goes through `logEventBindings`, so only the shared keys (`outcome`,
 * `durationMs`, `category`) sit at the top level and every attempt-specific
 * fact is a primitive under `detail`. `detail.to` is still de-identified: the
 * logger's `*.to` redact path covers it.
 */
function logOutcome(outcome: DispatchOutcome, job: EmailJob, ctx: AttemptCtx): void {
	const log = jobLogger(job);
	const record = (fields: Omit<LogEventFields, 'outcome' | 'durationMs'>) => ({
		event: 'mta.delivery.outcome',
		...logEventBindings({
			...fields,
			outcome: outcome.kind,
			durationMs: ctx.durationMs,
			detail: { to: job.to, ...fields.detail },
		}),
	});
	switch (outcome.kind) {
		case 'delivered':
			log.info(record({ detail: { ip: ctx.ip } }), 'Email delivered');
			return;
		case 'hard_bounce':
			log.warn(
				record({
					category: outcome.classification.category,
					detail: { error: outcome.error, smtpCode: outcome.smtpCode },
				}),
				'Hard bounce — permanent failure'
			);
			return;
		case 'deferred':
			log.info(
				record({
					category: outcome.classification.category,
					detail: {
						error: outcome.error,
						smtpCode: outcome.smtpCode,
						suggestedDelay: outcome.classification.suggestedDelayMs,
						// Carries the clamp note when the receiver dictated a retry
						// interval we refused to honour in full.
						annotation: outcome.classification.annotation,
					},
				}),
				`Deferred (${outcome.classification.category}) — will retry`
			);
			return;
		case 'held':
			log.info(
				record({ detail: { error: outcome.error, ip: ctx.ip } }),
				'Held on our side — will retry'
			);
			return;
		case 'soft_bounce':
			log.warn(record({ detail: { error: outcome.error } }), 'Soft bounce — connection failure');
			return;
		case 'ambiguous':
			log.warn(
				record({ detail: { error: outcome.error } }),
				'Ambiguous post-DATA outcome — terminal, not suppressed (message may have been delivered)'
			);
			return;
	}
}
