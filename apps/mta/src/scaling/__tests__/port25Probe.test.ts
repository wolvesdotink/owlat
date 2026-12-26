import { describe, expect, it, vi } from 'vitest';
import type { MxRecord } from 'node:dns';
import { classifyPort25, PORT25_PROBE_DOMAINS } from '@owlat/shared/port25';
import { probePort25Egress, type Port25TargetResult } from '../port25Probe.js';
import type { SmtpReachabilityDeps } from '../../routes/smtpReachability.js';

function codedError(code: string): Error & { code: string } {
	const error = new Error(code) as Error & { code: string };
	error.code = code;
	return error;
}

const resolveMxStub = ((hostname: string): Promise<MxRecord[]> =>
	Promise.resolve([
		{ exchange: `mx.${hostname}`, priority: 10 },
	])) as unknown as SmtpReachabilityDeps['resolveMx'];

/** Reachability deps whose connect outcome is decided per target domain. */
function reachability(
	connectByDomain: Record<string, 'ok' | 'timeout' | 'refused' | 'hang'>
): SmtpReachabilityDeps {
	return {
		resolveMx: resolveMxStub,
		now: () => 0,
		connect: ({ host }) => {
			const domain = host.replace(/^mx\./, '');
			const outcome = connectByDomain[domain] ?? 'ok';
			if (outcome === 'ok') return Promise.resolve();
			if (outcome === 'hang') return new Promise<void>(() => undefined);
			return Promise.reject(codedError(outcome === 'timeout' ? 'ETIMEDOUT' : 'ECONNREFUSED'));
		},
	};
}

const DOMAINS = [...PORT25_PROBE_DOMAINS];

function target(domain: string, outcome: Port25TargetResult['outcome']): Port25TargetResult {
	return { domain, outcome, elapsedMs: 1 };
}

describe('classifyPort25', () => {
	it('calls egress open as soon as one target connects', () => {
		expect(
			classifyPort25([
				target('gmail.com', 'timeout'),
				target('outlook.com', 'connected'),
				target('yahoo.com', 'timeout'),
			])
		).toEqual({ status: 'open', reason: 'connected' });
	});

	it('calls consistent silence across independent operators a block', () => {
		expect(
			classifyPort25([
				target('gmail.com', 'timeout'),
				target('outlook.com', 'timeout'),
				target('yahoo.com', 'timeout'),
			])
		).toEqual({ status: 'blocked', reason: 'all_targets_timed_out' });
	});

	it('refuses to call a single timed-out target a block', () => {
		expect(classifyPort25([target('gmail.com', 'timeout')])).toEqual({
			status: 'unknown',
			reason: 'insufficient_targets',
		});
	});

	it('reports refusals as unknown, never as clean and never as a block', () => {
		expect(
			classifyPort25([target('gmail.com', 'refused'), target('yahoo.com', 'refused')])
		).toEqual({ status: 'unknown', reason: 'inconclusive' });
		// A refusal is an ANSWER: the packet reached the network, so silence is not
		// consistent and this is not a provider block.
		expect(
			classifyPort25([
				target('gmail.com', 'timeout'),
				target('outlook.com', 'timeout'),
				target('yahoo.com', 'refused'),
			])
		).toEqual({ status: 'unknown', reason: 'inconclusive' });
	});

	it('still calls a block when one target could not even resolve its MX', () => {
		// A DNS hiccup on one operator says nothing about egress, so it must not
		// downgrade consistent silence across the two that DID answer.
		expect(
			classifyPort25([
				target('gmail.com', 'timeout'),
				target('outlook.com', 'timeout'),
				target('yahoo.com', 'resolution_error'),
			])
		).toEqual({ status: 'blocked', reason: 'all_targets_timed_out' });
	});

	it('will not call a block on one timeout beside one unusable target', () => {
		expect(
			classifyPort25([target('gmail.com', 'timeout'), target('yahoo.com', 'resolution_error')])
		).toEqual({ status: 'unknown', reason: 'insufficient_targets' });
	});

	it('reports no targets at all as unknown', () => {
		expect(classifyPort25([])).toEqual({ status: 'unknown', reason: 'insufficient_targets' });
	});
});

describe('probePort25Egress', () => {
	it('classifies open egress and records every target', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: reachability({}),
			domains: DOMAINS,
		});
		expect(result.status).toBe('open');
		expect(result.reason).toBe('connected');
		expect(result.targets.map((entry) => entry.domain)).toEqual(DOMAINS);
		expect(result.targets.every((entry) => entry.outcome === 'connected')).toBe(true);
	});

	it('classifies a silently blocked provider from consistent timeouts', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: reachability({
				'gmail.com': 'timeout',
				'outlook.com': 'timeout',
				'yahoo.com': 'timeout',
			}),
			domains: DOMAINS,
		});
		expect(result.status).toBe('blocked');
		expect(result.reason).toBe('all_targets_timed_out');
	});

	it('stays open when only one operator is unreachable', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: reachability({ 'gmail.com': 'timeout' }),
			domains: DOMAINS,
		});
		expect(result.status).toBe('open');
		expect(result.targets.find((entry) => entry.domain === 'gmail.com')?.outcome).toBe('timeout');
	});

	it('is bounded by its own deadline when a connect never settles', async () => {
		vi.useFakeTimers();
		try {
			let settled = false;
			const probe = probePort25Egress('203.0.113.10', {
				now: () => 1_000,
				reachability: reachability({
					'gmail.com': 'hang',
					'outlook.com': 'hang',
					'yahoo.com': 'hang',
				}),
				domains: DOMAINS,
				deadlineMs: 25,
			}).finally(() => (settled = true));
			await vi.advanceTimersByTimeAsync(24);
			expect(settled).toBe(false);
			// The deadline, not any connect, ends the probe.
			await vi.advanceTimersByTimeAsync(1);
			const result = await probe;
			expect(result.status).toBe('unknown');
			expect(result.reason).toBe('probe_deadline_exceeded');
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps the answers of operators that replied when another one hangs', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: reachability({ 'yahoo.com': 'hang' }),
			domains: DOMAINS,
			deadlineMs: 25,
		});
		// Gmail and Outlook connected: egress is demonstrably open, whatever Yahoo
		// is doing. Discarding the settled results would report `unknown` here.
		expect(result.status).toBe('open');
		expect(result.reason).toBe('connected');
		expect(result.targets.map((entry) => entry.domain)).toEqual(['gmail.com', 'outlook.com']);
	});

	it('reports a deadline in the reason when the answers that did arrive are inconclusive', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: reachability({ 'gmail.com': 'refused', 'outlook.com': 'hang' }),
			domains: ['gmail.com', 'outlook.com'],
			deadlineMs: 25,
		});
		expect(result.status).toBe('unknown');
		expect(result.reason).toBe('probe_deadline_exceeded');
		expect(result.targets.map((entry) => entry.domain)).toEqual(['gmail.com']);
	});

	it('never reports a hung probe as open or blocked', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: reachability({ 'gmail.com': 'hang' }),
			domains: ['gmail.com'],
			deadlineMs: 20,
		});
		expect(result.status).toBe('unknown');
		expect(result.targets).toEqual([]);
	});

	it('does not throw when the MX lookup itself fails', async () => {
		const result = await probePort25Egress('203.0.113.10', {
			now: () => 1_000,
			reachability: {
				...reachability({}),
				resolveMx: (() =>
					Promise.reject(codedError('ESERVFAIL'))) as unknown as SmtpReachabilityDeps['resolveMx'],
			},
			domains: DOMAINS,
		});
		expect(result.status).toBe('unknown');
		expect(result.targets.every((entry) => entry.outcome === 'error')).toBe(true);
	});
});
