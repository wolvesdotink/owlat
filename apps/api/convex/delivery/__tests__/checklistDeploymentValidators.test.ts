import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../checklistProviderDetection', () => ({
	detectIpProvider: vi.fn(async () => null),
}));

import { detectIpProvider } from '../checklistProviderDetection';
import {
	OUTBOUND_IDENTITY_MAX_AGE_MS,
	observeDeploymentCheck,
} from '../checklistDeploymentValidators';
import { boundedObservedValues } from '../checklistEvidence';
import type { ChecklistVerificationContext } from '../checklistValidatorTypes';

function parsedIdentityObservation(
	values: readonly string[],
	ip: string
): Record<string, unknown> | undefined {
	return values
		.map((value) => {
			try {
				return JSON.parse(value) as Record<string, unknown>;
			} catch {
				return undefined;
			}
		})
		.find((value) => value?.['kind'] === 'outbound_identity' && value['ip'] === ip);
}

function context(dnsblCheckedAt?: number): ChecklistVerificationContext {
	return {
		domain: null,
		settings: null,
		routes: [],
		relayIdentities: [],
		// Required rather than optional since P0.4: an empty list is a real answer
		// ("no relay is ready"), an omission is not, and the `deployment.relay`
		// item's fail-closed verdict reads identically to both.
		readyRelayKinds: [],
		tracking: [],
		postmaster: null,
		warming: {
			syncedAt: Date.now(),
			phase: 'graduated',
			totalDailyCap: 1,
			totalSentToday: 0,
			ipCount: 1,
			ips: [
				{
					ip: '203.0.113.10',
					phase: 'graduated',
					currentDay: 30,
					dailyCap: 1,
					sentToday: 0,
					bounceRate: 0,
					deferralRate: 0,
					pool: 'campaign',
					active: true,
					dnsbl: 'clean',
					...(dnsblCheckedAt === undefined ? {} : { dnsblCheckedAt }),
				},
			],
		} as ChecklistVerificationContext['warming'],
	};
}

describe('the warm-up check', () => {
	function rampContext(overrides: {
		phase?: string;
		sentToday?: number;
		bounceRate?: number;
		deferralRate?: number;
	}) {
		const snapshot = context();
		snapshot.warming = {
			...snapshot.warming!,
			phase: overrides.phase ?? 'ramp',
			ips: [
				{
					...snapshot.warming!.ips[0]!,
					phase: overrides.phase ?? 'ramp',
					currentDay: 6,
					sentToday: overrides.sentToday ?? 400,
					bounceRate: overrides.bounceRate ?? 0.005,
					deferralRate: overrides.deferralRate ?? 0.02,
				},
			],
		} as ChecklistVerificationContext['warming'];
		return snapshot;
	}

	it('passes a ramp that is progressing normally', async () => {
		await expect(
			observeDeploymentCheck('deployment.warmup', rampContext({}), false)
		).resolves.toMatchObject({ status: 'pass' });
	});

	it('warns while the ramp is halted or stepping back', async () => {
		await expect(
			observeDeploymentCheck('deployment.warmup', rampContext({ phase: 'plateau' }), false)
		).resolves.toMatchObject({ status: 'warn' });
		await expect(
			observeDeploymentCheck('deployment.warmup', rampContext({ deferralRate: 0.2 }), false)
		).resolves.toMatchObject({ status: 'warn' });
	});

	it('passes high rates on fewer attempts than the MTA judges a day on', async () => {
		await expect(
			observeDeploymentCheck(
				'deployment.warmup',
				rampContext({ sentToday: 4, deferralRate: 0.25 }),
				false
			)
		).resolves.toMatchObject({ status: 'pass' });
	});
});

describe('deployment checklist validator freshness', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(detectIpProvider).mockResolvedValue(null);
	});

	it('does not pass clean DNSBL state without a recent underlying check timestamp', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-07-26T12:00:00Z'));
		const now = Date.now();
		await expect(
			observeDeploymentCheck('deployment.dnsbl', context(), false)
		).resolves.toMatchObject({
			status: 'warn',
		});
		await expect(
			observeDeploymentCheck('deployment.dnsbl', context(now - 31 * 60_000), false)
		).resolves.toMatchObject({ status: 'warn' });
		await expect(
			observeDeploymentCheck('deployment.dnsbl', context(now - 29 * 60_000), false)
		).resolves.toMatchObject({ status: 'pass' });
		vi.useRealTimers();
	});

	it('judges identity verdicts from the last hourly MTA sweep, not only the last 15 minutes', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-09-28T09:30:00Z'));
		const now = Date.now();
		const withIdentityCheckedAt = (checkedAt: number) => {
			const snapshot = context(now);
			snapshot.warming!.ips[0]!.fcrdns = {
				ehlo: 'mail.example.test',
				ptrNames: ['mail.example.test'],
				isPtrPresent: true,
				isPtrFqdn: true,
				isForwardConfirmed: true,
				isEhloMatched: true,
				verdict: 'pass',
				isGenericPtr: false,
				checkedAt,
				isOverridden: false,
			};
			return snapshot;
		};
		for (const itemId of ['deployment.ptr', 'deployment.ptr_nongeneric'] as const) {
			await expect(
				observeDeploymentCheck(itemId, withIdentityCheckedAt(now - 30 * 60_000), false)
			).resolves.toMatchObject({ status: 'pass' });
			await expect(
				observeDeploymentCheck(
					itemId,
					withIdentityCheckedAt(now - OUTBOUND_IDENTITY_MAX_AGE_MS - 60_000),
					false
				)
			).resolves.toMatchObject({
				status: 'warn',
				diagnostic: expect.stringContaining('missing or too old'),
			});
		}
		vi.useRealTimers();
	});

	it('warns that GMX and WEB.DE refuse a generic PTR, without failing the check', async () => {
		const snapshot = context(Date.now());
		snapshot.warming!.ips[0]!.fcrdns = {
			ehlo: 'static.host.example.test',
			ptrNames: ['static.host.example.test'],
			isPtrPresent: true,
			isPtrFqdn: true,
			isForwardConfirmed: true,
			isEhloMatched: true,
			verdict: 'warn',
			isGenericPtr: true,
			checkedAt: Date.now(),
			isOverridden: false,
		};
		await expect(
			observeDeploymentCheck('deployment.ptr_nongeneric', snapshot, false)
		).resolves.toMatchObject({
			status: 'warn',
			diagnostic: expect.stringContaining('GMX and WEB.DE will probably refuse'),
		});
	});

	it('reports a fresh listed DNSBL result as a reputation finding, not stale telemetry', async () => {
		const listed = context(Date.now());
		listed.warming!.ips[0]!.dnsbl = 'critical';
		await expect(observeDeploymentCheck('deployment.dnsbl', listed, false)).resolves.toMatchObject({
			status: 'fail',
			diagnostic: expect.stringContaining('is listed'),
		});
	});

	it.each(['critical', 'degraded'] as const)(
		'fails when one address is %s even though another one is unknown',
		async (listing) => {
			const mixed = context(Date.now());
			mixed.warming!.ips[0]!.dnsbl = listing;
			mixed.warming!.ips.push({
				...mixed.warming!.ips[0]!,
				ip: '203.0.113.11',
				dnsbl: 'unknown',
			});
			await expect(observeDeploymentCheck('deployment.dnsbl', mixed, false)).resolves.toMatchObject(
				{
					status: 'fail',
					diagnostic: expect.stringContaining('is listed'),
				}
			);
		}
	);

	it('warns, not fails, when no address is listed and one is unknown', async () => {
		const mixed = context(Date.now());
		mixed.warming!.ips.push({ ...mixed.warming!.ips[0]!, ip: '203.0.113.11', dnsbl: 'unknown' });
		await expect(observeDeploymentCheck('deployment.dnsbl', mixed, false)).resolves.toMatchObject({
			status: 'warn',
			diagnostic: expect.stringContaining('unknown standing'),
			isInconclusive: true,
		});
	});

	it('marks a stale DNSBL snapshot inconclusive and a listing conclusive', async () => {
		const stale = context(Date.now());
		stale.warming!.ips[0]!.dnsblCheckedAt = Date.now() - 31 * 60_000;
		await expect(observeDeploymentCheck('deployment.dnsbl', stale, false)).resolves.toMatchObject({
			status: 'warn',
			isInconclusive: true,
		});
		const listed = context(Date.now());
		listed.warming!.ips[0]!.dnsbl = 'critical';
		await expect(
			observeDeploymentCheck('deployment.dnsbl', listed, false)
		).resolves.not.toHaveProperty('isInconclusive');
	});

	it('evaluates the IPv4 port-25 proof independently from a failing IPv6 probe', async () => {
		const now = Date.now();
		const mixed = context(now);
		mixed.warming!.ips.push({
			...mixed.warming!.ips[0]!,
			ip: '2001:db8::10',
		});
		mixed.settings = {
			mtaHealth: {
				status: 'degraded',
				observedAt: now,
				smtpOutbound: {
					status: 'degraded',
					checkedAt: now,
					ips: [
						{ ip: '203.0.113.10', status: 'ok' },
						{ ip: '2001:db8::10', status: 'failed', reason: 'unroutable' },
					],
				},
			},
		} as ChecklistVerificationContext['settings'];
		await expect(observeDeploymentCheck('deployment.port25', mixed, false)).resolves.toMatchObject({
			status: 'pass',
			observedValues: ['203.0.113.10=ok'],
		});
	});

	it.each([
		['deployment.fcrdns', '203.0.113.10'],
		['deployment.ipv6_aaaa', '2001:db8::10'],
	] as const)('keeps a fresh %s mismatch pending until the final retry', async (itemId, ip) => {
		const now = Date.now();
		const mismatch = context(now);
		mismatch.warming!.ips = [
			{
				...mismatch.warming!.ips[0]!,
				ip,
				fcrdns: {
					ehlo: 'mail.example.test',
					ptrNames: ['ptr.example.test'],
					isPtrPresent: true,
					isPtrFqdn: true,
					isForwardConfirmed: false,
					isEhloMatched: false,
					verdict: 'fail',
					isGenericPtr: false,
					reason: 'forward-mismatch',
					checkedAt: now,
					isOverridden: false,
				},
			},
		];
		const pending = await observeDeploymentCheck(itemId, mismatch, false);
		expect(pending.status).toBe('pending-dns');
		const raw = parsedIdentityObservation(pending.observedValues, ip);
		expect(raw).toMatchObject({
			ptrNames: ['ptr.example.test'],
			ehlo: 'mail.example.test',
			reason: 'forward-mismatch',
			checkedAt: now,
		});
		expect(pending.diagnostic).toContain('PTR ptr.example.test');
		await expect(observeDeploymentCheck(itemId, mismatch, true)).resolves.toMatchObject({
			status: 'fail',
		});
	});

	it('uses specific VPS guidance evidence only when every selected address agrees', async () => {
		const mixed = context(Date.now());
		mixed.warming!.ips.push({
			...mixed.warming!.ips[0]!,
			ip: '203.0.113.11',
		});
		vi.mocked(detectIpProvider).mockImplementation(async (ip) =>
			ip === '203.0.113.10' ? 'hetzner' : 'digitalocean'
		);
		const observation = await observeDeploymentCheck('deployment.ptr', mixed, false);
		expect(observation.observedValues).toContain('vps-provider=mixed-or-unknown');
		expect(observation.observedValues).not.toContain('vps-provider=hetzner');
		expect(observation.observedValues).not.toContain('vps-provider=digitalocean');
		expect(detectIpProvider).toHaveBeenCalledTimes(2);
	});

	it('keeps DNS-controlled identity delimiters inside structured fields', async () => {
		const now = Date.now();
		const spoofed = context(now);
		spoofed.warming!.ips[0]!.fcrdns = {
			...spoofed.warming!.ips[0]!.fcrdns!,
			ptrNames: ['ptr.example.test; reason=pass'],
			reason: 'mismatch; checkedAt=0' as never,
			checkedAt: now,
		};

		const observation = await observeDeploymentCheck('deployment.ptr', spoofed, false);
		expect(parsedIdentityObservation(observation.observedValues, '203.0.113.10')).toMatchObject({
			ptrNames: ['ptr.example.test; reason=pass'],
			reason: 'mismatch; checkedAt=0',
			checkedAt: now,
		});
	});

	it('keeps escape-heavy identity JSON parseable through persistence bounds', async () => {
		const now = Date.now();
		const escapeHeavy = '\\"'.repeat(200);
		const identity = context(now);
		identity.warming!.ips[0] = {
			...identity.warming!.ips[0]!,
			ip: escapeHeavy,
			fcrdns: {
				ehlo: escapeHeavy,
				ptrNames: Array.from({ length: 4 }, () => escapeHeavy),
				isPtrPresent: true,
				isPtrFqdn: true,
				isForwardConfirmed: false,
				isEhloMatched: false,
				verdict: 'fail',
				isGenericPtr: false,
				reason: escapeHeavy as never,
				checkedAt: now,
				isOverridden: false,
			},
		};

		const observation = await observeDeploymentCheck('deployment.ptr', identity, false);
		const structured = boundedObservedValues(observation.observedValues).find((value) => {
			try {
				return (JSON.parse(value) as Record<string, unknown>)['kind'] === 'outbound_identity';
			} catch {
				return false;
			}
		});
		expect(structured).toBeDefined();
		expect(structured!.length).toBeLessThanOrEqual(512);
		expect(() => JSON.parse(structured!)).not.toThrow();
	});

	it.each([
		['deployment.ptr', '203.0.113.10'],
		['deployment.ptr_nongeneric', '203.0.113.10'],
		['deployment.ehlo_ptr', '203.0.113.10'],
		['deployment.ipv6_ptr', '2001:db8::10'],
	] as const)('preserves every required bounded identity field for %s', async (itemId, ip) => {
		const now = Date.now();
		const identity = context(now);
		identity.warming!.ips = [
			{
				...identity.warming!.ips[0]!,
				ip,
				fcrdns: {
					ehlo: `mail-${'e'.repeat(250)}.example.test`,
					ptrNames: Array.from(
						{ length: 4 },
						(_, index) => `ptr-${index}-${'p'.repeat(240)}.example.test`
					),
					isPtrPresent: true,
					isPtrFqdn: true,
					isForwardConfirmed: false,
					isEhloMatched: false,
					verdict: 'fail',
					isGenericPtr: true,
					reason: `mismatch-${'r'.repeat(300)}` as never,
					checkedAt: now,
					isOverridden: false,
				},
			},
		];

		const observation = await observeDeploymentCheck(itemId, identity, false);
		const serialized = observation.observedValues.find((value) => {
			try {
				return (JSON.parse(value) as Record<string, unknown>)['ip'] === ip;
			} catch {
				return false;
			}
		});
		expect(serialized).toBeDefined();
		expect(serialized!.length).toBeLessThanOrEqual(512);
		const raw = JSON.parse(serialized!) as Record<string, unknown>;
		expect(raw).toMatchObject({
			kind: 'outbound_identity',
			ip,
			checkedAt: now,
		});
		expect(raw).toHaveProperty('ptrNames');
		expect(raw).toHaveProperty('ehlo');
		expect(raw).toHaveProperty('reason');
		expect(serialized).toContain('…[length=');
	});

	it('retries a fresh IPv6 SPF mismatch before failing', async () => {
		const now = Date.now();
		const mismatch = context(now);
		mismatch.warming!.ips = [
			{
				...mismatch.warming!.ips[0]!,
				ip: '2001:db8::10',
				ipv6Spf: {
					domain: 'bounce.example.test',
					verdict: 'fail',
					reason: 'missing-exact-ip6',
					checkedAt: now,
				} as never,
			},
		];

		await expect(
			observeDeploymentCheck('deployment.ipv6_spf', mismatch, false)
		).resolves.toMatchObject({ status: 'pending-dns' });
		await expect(
			observeDeploymentCheck('deployment.ipv6_spf', mismatch, true)
		).resolves.toMatchObject({ status: 'fail' });
	});

	it('orders required identity evidence ahead of optional per-IP provider detail', async () => {
		const now = Date.now();
		const many = context(now);
		many.warming!.ips = Array.from({ length: 20 }, (_, index) => ({
			...many.warming!.ips[0]!,
			ip: `203.0.113.${index + 1}`,
			fcrdns: {
				ehlo: `mail-${index}.example.test`,
				ptrNames: [`ptr-${index}.example.test`],
				isPtrPresent: true,
				isPtrFqdn: true,
				isForwardConfirmed: true,
				isEhloMatched: true,
				verdict: 'pass' as const,
				isGenericPtr: false,
				checkedAt: now,
				isOverridden: false,
			},
		}));

		const observation = await observeDeploymentCheck('deployment.ptr', many, false);
		expect(observation.observedValues[0]).toBe('vps-provider=mixed-or-unknown');
		expect(
			observation.observedValues
				.slice(1, 16)
				.every(
					(value) => (JSON.parse(value) as Record<string, unknown>)['kind'] === 'outbound_identity'
				)
		).toBe(true);
		expect(observation.observedValues).not.toEqual(
			expect.arrayContaining([expect.stringContaining('vps-provider-ip=')])
		);
	});
});
