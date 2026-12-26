/**
 * Pre-flight outbound port-25 egress probe.
 *
 * Many VPS providers block outbound TCP/25 by dropping the packets rather than
 * refusing them, so a single failed connection is indistinguishable from one
 * unreachable recipient. This probe binds the sending address and opens a plain
 * TCP connection to several independent well-known MX hosts: consistent silence
 * across all of them is the signature of a provider block.
 *
 * It reuses the shipped reachability probe rather than opening a second socket
 * path, and the whole thing is bounded by a deadline — an audit that hangs is an
 * audit nobody runs.
 */

import type { Port25EgressStatus } from '@owlat/shared/ipAudit';
import {
	classifyPort25,
	PORT25_PROBE_DOMAINS,
	type Port25Reason,
	type Port25TargetOutcome,
} from '@owlat/shared/port25';
import {
	probeSmtpReachability,
	type SmtpProbeFailureReason,
	type SmtpReachabilityDeps,
} from '../routes/smtpReachability.js';

/** Whole-probe budget. Individual connects are already capped by the shipped probe. */
const PORT25_PROBE_DEADLINE_MS = 20_000;

export interface Port25TargetResult {
	domain: string;
	outcome: Port25TargetOutcome;
	mx?: string;
	elapsedMs: number;
}

export interface Port25ProbeResult {
	ip: string;
	status: Port25EgressStatus;
	reason: Port25Reason;
	checkedAt: number;
	targets: Port25TargetResult[];
}

export interface Port25ProbeDeps {
	now: () => number;
	/** Omitted in production: the shipped probe supplies the real socket path. */
	reachability?: SmtpReachabilityDeps;
	deadlineMs?: number;
	domains?: readonly string[];
}

function outcomeFor(reason: SmtpProbeFailureReason | undefined): Port25TargetOutcome {
	switch (reason) {
		case 'timeout':
			return 'timeout';
		case 'connection_refused':
			return 'refused';
		case 'network_unreachable':
		case 'source_ip_unavailable':
			return 'unreachable';
		case 'target_resolution_error':
			return 'resolution_error';
		default:
			return 'error';
	}
}

/** Probe one sending address against every configured target, under a deadline. */
export async function probePort25Egress(
	ip: string,
	deps: Port25ProbeDeps
): Promise<Port25ProbeResult> {
	const domains = deps.domains ?? PORT25_PROBE_DOMAINS;
	const deadlineMs = deps.deadlineMs ?? PORT25_PROBE_DEADLINE_MS;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<'deadline'>((resolve) => {
		deadlineTimer = setTimeout(() => resolve('deadline'), deadlineMs);
	});

	const probes = domains.map(async (domain): Promise<Port25TargetResult> => {
		const targetStartedAt = deps.now();
		try {
			const result = await probeSmtpReachability([ip], deps.reachability, domain);
			const observation = result.ips[0];
			return {
				domain,
				outcome: observation?.status === 'ok' ? 'connected' : outcomeFor(observation?.reason),
				...(result.targetMx ? { mx: result.targetMx } : {}),
				elapsedMs: deps.now() - targetStartedAt,
			};
		} catch {
			return { domain, outcome: 'error', elapsedMs: deps.now() - targetStartedAt };
		}
	});

	try {
		// Race each target against the deadline INDIVIDUALLY: one operator that
		// hangs must not discard the answers the others already gave us. A probe
		// where Gmail connected and Yahoo never replied is `open`, not `unknown`.
		const settled = await Promise.all(
			probes.map((probe) => Promise.race([probe, deadline] as const))
		);
		const answered = settled.filter(
			(result): result is Port25TargetResult => result !== 'deadline'
		);
		if (answered.length === 0) {
			return {
				ip,
				status: 'unknown',
				reason: 'probe_deadline_exceeded',
				checkedAt: deps.now(),
				targets: [],
			};
		}
		const { status, reason } = classifyPort25(answered);
		const hung = settled.length - answered.length;
		return {
			ip,
			status,
			// Say why an inconclusive verdict is inconclusive: some targets never
			// answered at all.
			reason: status === 'unknown' && hung > 0 ? 'probe_deadline_exceeded' : reason,
			checkedAt: deps.now(),
			targets: answered,
		};
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		// The in-flight probes are already bounded by the shipped connect timeout;
		// swallow their late rejection so the deadline path never leaks one.
		for (const probe of probes) void probe.catch(() => undefined);
	}
}
