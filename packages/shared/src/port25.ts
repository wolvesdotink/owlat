/**
 * What a set of port-25 connection attempts says about a server's egress.
 *
 * Pure, so the MTA's probe and the setup wizards' sending preflight reach the
 * same verdict from the same attempts.
 */

import type { Port25EgressStatus } from './ipAudit';

/** Independent operators: one of them being down must not read as a block. */
export const PORT25_PROBE_DOMAINS = ['gmail.com', 'outlook.com', 'yahoo.com'] as const;

export type Port25TargetOutcome =
	| 'connected'
	| 'timeout'
	| 'refused'
	| 'unreachable'
	| 'resolution_error'
	| 'error';

export type Port25Reason =
	| 'connected'
	| 'all_targets_timed_out'
	| 'insufficient_targets'
	| 'probe_deadline_exceeded'
	| 'inconclusive';

/**
 * Classify a set of per-target outcomes. Pure: no clock, no sockets.
 *
 * One success proves egress. Consistent silence across at least two independent
 * operators is a provider block. Everything else is inconclusive, and
 * inconclusive is reported as UNKNOWN — never as clean and never as blocked.
 */
export function classifyPort25(targets: readonly { outcome: Port25TargetOutcome }[]): {
	status: Port25EgressStatus;
	reason: Port25Reason;
} {
	if (targets.length === 0) return { status: 'unknown', reason: 'insufficient_targets' };
	if (targets.some((target) => target.outcome === 'connected')) {
		return { status: 'open', reason: 'connected' };
	}
	// Only targets that produced a NETWORK-LEVEL answer can testify about egress.
	// An MX that would not resolve, or a probe that failed before it opened a
	// socket, says nothing about port 25 — counting it would let one DNS hiccup
	// downgrade a genuine provider block to "unknown".
	const answered = targets.filter(
		(target) => target.outcome !== 'resolution_error' && target.outcome !== 'error'
	);
	const timedOut = answered.filter((target) => target.outcome === 'timeout');
	// Silence — not a refusal, not an unreachable network — is the signature of a
	// provider block, and it has to be consistent across at least two operators.
	if (timedOut.length >= 2 && timedOut.length === answered.length) {
		return { status: 'blocked', reason: 'all_targets_timed_out' };
	}
	if (timedOut.length > 0 && answered.length < 2) {
		return { status: 'unknown', reason: 'insufficient_targets' };
	}
	return { status: 'unknown', reason: 'inconclusive' };
}
