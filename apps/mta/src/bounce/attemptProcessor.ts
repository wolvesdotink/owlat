/** Apply one classified bounce attempt while preserving its SMTP retry semantics. */

import { logger } from '../monitoring/logger.js';
import { applyEffects } from './effects.js';
import {
	completeComplaint,
	releaseComplaint,
	runComplaintEffect,
	type ComplaintDedupReservation,
} from './fblProcessor.js';
import { attachFeedbackProvenance } from './feedbackProvenance.js';
import { lateFailureEffects, lateFailureOf, reserveLateFailure } from './lateFailure.js';
import { reduce } from './outcome.js';
import { logAttempt } from './serverHelpers.js';
import { TransientFeedbackProcessingError } from './transientFeedbackError.js';
import type { BasePhaseCtx, BounceAttempt, PhaseDeps } from './types.js';

export async function processBounceAttempt(
	deps: PhaseDeps,
	attempt: BounceAttempt,
	ctx: BasePhaseCtx
): Promise<void> {
	let reservation = attempt.kind === 'fbl' ? attempt.dedupReservation : undefined;
	try {
		const attributedAttempt = await attachFeedbackProvenance(deps.redis, attempt);
		logAttempt(attributedAttempt, ctx.parsed);
		const lateFailure = lateFailureOf(attributedAttempt);
		if (lateFailure) {
			const dedup = await reserveLateFailure(deps.redis, lateFailure);
			if (dedup.kind === 'completed') return;
			reservation = dedup.reservation;
		}
		const held = reservation;
		await applyEffects(
			lateFailure
				? await lateFailureEffects(deps.redis, lateFailure)
				: reduce(attributedAttempt, ctx).effects,
			deps,
			held
				? {
						runSecondary: (effectIdentity, apply) =>
							runComplaintEffect(deps.redis, held, effectIdentity, apply),
					}
				: undefined
		);
		if (held) await completeComplaint(deps.redis, held);
	} catch (error) {
		if (reservation && error instanceof TransientFeedbackProcessingError) {
			await releaseReservation(deps, reservation);
		} else if (reservation) {
			// Generic effect failures are SMTP-ACKed. Durable callbacks run before
			// best-effort effects, so the dedup state must match that disposition.
			try {
				await completeComplaint(deps.redis, reservation);
			} catch (completionError) {
				await releaseReservation(deps, reservation);
				throw completionError;
			}
		}
		throw error;
	}
}

async function releaseReservation(
	deps: PhaseDeps,
	reservation: ComplaintDedupReservation
): Promise<void> {
	await releaseComplaint(deps.redis, reservation).catch((error) =>
		logger.error({ err: error }, 'Failed to release feedback deduplication reservation')
	);
}
