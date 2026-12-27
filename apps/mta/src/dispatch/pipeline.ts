/**
 * Dispatch pipeline — the ordered pre-send check sequence.
 *
 * A Phase is a typed step `Phase<TIn, TOut>` whose input/output ctx threads
 * forward into the next phase. The runner short-circuits on the first
 * non-`continue` outcome and returns typed defer/drop data; it never throws
 * `DeferError`. Translation to GroupMQ's `DeferError` happens in
 * `apps/mta/src/queue/handler.ts`.
 *
 * The generic compose-and-short-circuit machinery lives in
 * `apps/mta/src/lib/phasePipeline.ts`; this module binds it to the dispatch
 * domain's deps/ctx and its `defer`/`drop` terminal vocabulary.
 *
 * See CONTEXT.md's MTA dispatch section.
 */

import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import type { RoutingReentryReason } from '../queue/routingReentryHandoff.js';
import type { BasePhaseCtx, PhaseDeps } from './types.js';
import {
	compose as composeGeneric,
	runPipeline as runPipelineGeneric,
	type ComposedPipeline,
	type Phase as GenericPhase,
	type Pipeline as GenericPipeline,
	type PipelineResult as GenericPipelineResult,
} from '../lib/phasePipeline.js';

/**
 * A dispatch terminal outcome.
 *
 * - `defer` re-queues the attempt with the given delay. `bounceCause` is whose
 *   problem the hold is, read if the message expires while held. Absent means
 *   the sender's: a phase holds a message before any receiver has heard of it,
 *   on a limit, a breaker or an IP shortage of our own, so running out of time
 *   there says nothing about the address. A phase that stands in for a
 *   recipient-side failure names `recipient`.
 * - `routing_reentry` hands the message back to Convex, which routes it again.
 *   `reentryReason` travels to Convex; `reason` is for people.
 * - `drop` ends the attempt without a re-queue (used by content screening
 *   and the suppression check, which also withdraws marketing mail to an
 *   address that unsubscribed).
 */
export type DispatchTerminal =
	| { kind: 'defer'; delayMs: number; reason: string; bounceCause?: BounceCause }
	| { kind: 'routing_reentry'; reentryReason: RoutingReentryReason; reason: string }
	| { kind: 'drop'; status: 'screened' | 'suppressed' | 'unsubscribed'; reason: string };

/**
 * One step in the pipeline. The runner discovers the step's name via this
 * record so logs and telemetry can attribute defers to the phase that
 * emitted them.
 */
export type Phase<TIn extends BasePhaseCtx, TOut extends BasePhaseCtx> = GenericPhase<
	PhaseDeps,
	TIn,
	TOut,
	DispatchTerminal
>;

/**
 * The pipeline's collected output. Mirrors a phase's outcome but is what the
 * runner returns — the caller (handler.ts) translates `defer` into a
 * `DeferError` throw.
 */
export type PipelineResult<TOut extends BasePhaseCtx> = GenericPipelineResult<
	TOut,
	DispatchTerminal
>;

/**
 * A composed pipeline. Carries the input ctx type and the final output ctx
 * type so callers and tests can pass the right initial ctx.
 */
export type Pipeline<TIn extends BasePhaseCtx, TOut extends BasePhaseCtx> = GenericPipeline<
	PhaseDeps,
	BasePhaseCtx,
	TIn,
	TOut,
	DispatchTerminal
>;

/**
 * Compose a list of phases into a Pipeline.
 *
 * The output ctx type of each phase must match the input ctx type of the
 * next; TypeScript catches a reordering bug at compile time via the
 * generic `Compose` helper.
 */
export function compose<
	const Phases extends readonly [
		Phase<BasePhaseCtx, BasePhaseCtx>,
		...Array<Phase<BasePhaseCtx, BasePhaseCtx>>,
	],
>(...phases: Phases): ComposedPipeline<PhaseDeps, BasePhaseCtx, DispatchTerminal, Phases> {
	return composeGeneric<PhaseDeps, BasePhaseCtx, DispatchTerminal, Phases>(...phases);
}

/**
 * Run a pipeline against a base ctx. Thin wrapper over `pipeline.run` for
 * symmetry with `applyEffects` / `reduce` at the call site.
 */
export function runPipeline<TIn extends BasePhaseCtx, TOut extends BasePhaseCtx>(
	deps: PhaseDeps,
	pipeline: Pipeline<TIn, TOut>,
	ctx: TIn
): Promise<PipelineResult<TOut>> {
	return runPipelineGeneric(deps, pipeline, ctx);
}
