import { afterEach, describe, it, expect, vi } from 'vitest';
import {
	evaluateIpAuditReport,
	evaluateMtaHealth,
	evaluateMtaIdentityHealth,
	evaluateOutboundPort25,
	evaluateSendPath,
	evaluateSiteUrl,
	probeMtaHealth,
	probeMtaIdentityHealth,
} from '../doctor';
import { DELIVERY_PROVIDER_KINDS, type FeatureFlagState } from '@owlat/shared/featureFlags';
import type { DoctorFinding } from '../../lib/doctorReport';

/** A finding's message as printed (sanitized; no `.env` for the known-secret pass). */
const text = (finding: DoctorFinding | undefined): string => String(finding?.message ?? '');

/**
 * `evaluateSendPath` is the pure decision that drives doctor's SEND-PATH check
 * (and thus its exit code). It is unit-tested directly because `runDoctor` reads
 * the filesystem and shells out via the Bun runtime, which is unavailable under
 * the vitest/node test environment.
 */
describe('doctor — evaluateSendPath', () => {
	const sending: FeatureFlagState = { campaigns: true };

	it('returns no findings when no sending feature is active (nothing to verify)', () => {
		const receivingOnly: FeatureFlagState = {
			campaigns: false,
			transactional: false,
			automations: false,
			inbox: true,
		};
		expect(evaluateSendPath(receivingOnly, { EMAIL_PROVIDER: 'mta' })).toEqual([]);
		// Even with a totally empty env — a receiving-only posture needs no provider.
		expect(evaluateSendPath(receivingOnly, {})).toEqual([]);
	});

	it('FAILS when provider=mta but MTA_API_URL is absent', () => {
		const findings = evaluateSendPath(sending, { EMAIL_PROVIDER: 'mta', MTA_API_KEY: 'k' });
		const urlFinding = findings.find((f) => text(f).includes('MTA_API_URL'));
		expect(urlFinding?.ok).toBe(false);
		// Doctor fails iff any finding is not ok.
		expect(findings.some((f) => !f.ok)).toBe(true);
	});

	it('PASSES when provider=mta and both MTA_API_URL and MTA_API_KEY are present', () => {
		const findings = evaluateSendPath(sending, {
			EMAIL_PROVIDER: 'mta',
			MTA_API_URL: 'http://mta:3100',
			MTA_API_KEY: 'mta_secret',
		});
		expect(findings).toHaveLength(2);
		expect(findings.every((f) => f.ok)).toBe(true);
	});

	it('FAILS when a sending feature is enabled but EMAIL_PROVIDER is unset', () => {
		const findings = evaluateSendPath(sending, {});
		expect(findings).toHaveLength(1);
		expect(findings[0]?.ok).toBe(false);
		expect(text(findings[0])).toMatch(/EMAIL_PROVIDER is unset/);
	});

	it('FAILS when EMAIL_PROVIDER names an unknown provider (no implicit MTA default)', () => {
		const findings = evaluateSendPath(sending, { EMAIL_PROVIDER: 'sendgrid' });
		expect(findings).toHaveLength(1);
		expect(findings[0]?.ok).toBe(false);
		expect(text(findings[0])).toContain('sendgrid');
	});

	// The two rejection messages name the choices, and the guard that rejected is
	// `DELIVERY_PROVIDER_KINDS` membership — so the message must name that whole
	// list, derived. Asserted against the catalog rather than against a hand-typed
	// string: a provider added to the catalog then fails HERE instead of shipping
	// a doctor that refuses a kind it also accepts.
	it.each([
		['unknown provider', { EMAIL_PROVIDER: 'sendgrid' }],
		['unset provider', {}],
	])('names every delivery provider kind when rejecting an %s', (_label, env) => {
		const message = text(evaluateSendPath(sending, env)[0]);
		for (const kind of DELIVERY_PROVIDER_KINDS) {
			expect(message).toContain(kind);
		}
		expect(message).toContain(DELIVERY_PROVIDER_KINDS.join('|'));
	});

	it('FAILS when provider=ses is missing a required credential', () => {
		const findings = evaluateSendPath(sending, {
			EMAIL_PROVIDER: 'ses',
			AWS_SES_REGION: 'us-east-1',
			AWS_SES_ACCESS_KEY_ID: 'AKIA...',
			// AWS_SES_SECRET_ACCESS_KEY intentionally absent
		});
		expect(findings.some((f) => !f.ok)).toBe(true);
		const secret = findings.find((f) => text(f).includes('AWS_SES_SECRET_ACCESS_KEY'));
		expect(secret?.ok).toBe(false);
	});

	it('PASSES when provider=resend and RESEND_API_KEY is present', () => {
		const findings = evaluateSendPath(sending, {
			EMAIL_PROVIDER: 'resend',
			RESEND_API_KEY: 're_x',
		});
		expect(findings).toHaveLength(1);
		expect(findings[0]?.ok).toBe(true);
	});
});

describe('doctor — evaluateMtaHealth', () => {
	const healthy = {
		status: 'ok',
		redis: 'connected',
		worker: { alive: true },
		dns: 'ok',
		emergency: { allIpsBlocked: false },
		ips: [
			{
				ip: '192.0.2.10',
				fcrdns: { verdict: 'pass', ehlo: 'mail1.example.com', ptrNames: ['mail1.example.com'] },
			},
			{
				ip: '192.0.2.11',
				fcrdns: { verdict: 'pass', ehlo: 'mail2.example.com', ptrNames: ['mail2.example.com'] },
			},
		],
		smtpOutbound: {
			status: 'ok',
			ips: [
				{ ip: '192.0.2.10', status: 'ok' },
				{ ip: '192.0.2.11', status: 'ok' },
			],
		},
	};

	it('passes each infrastructure and per-IP SMTP check when healthy', () => {
		const findings = evaluateMtaHealth(healthy);
		expect(findings).toHaveLength(8);
		expect(findings.every((finding) => finding.ok)).toBe(true);
	});

	it('fails the sending IP whose mail receivers see arrive from another address', () => {
		const findings = evaluateMtaHealth({
			...healthy,
			ips: [
				{
					...healthy.ips[0],
					active: false,
					blockReasons: ['egress-address'],
					egressAddress: { verdict: 'fail', observed: '192.0.2.99', checkedAt: 1 },
				},
				{ ...healthy.ips[1], egressAddress: { verdict: 'unverified', checkedAt: 1 } },
			],
		});
		const egress = findings.filter((finding) => finding.check === 'mta.egress_address');
		expect(egress).toHaveLength(1);
		expect(egress[0]?.ok).toBe(false);
		expect(egress[0]?.subject).toBe('192.0.2.10');
		expect(text(egress[0])).toContain('arrive from 192.0.2.99');
	});

	it('passes a generic PTR but says who will refuse it', () => {
		const findings = evaluateMtaHealth({
			...healthy,
			ips: healthy.ips.map((item) => ({
				...item,
				fcrdns: { ...item.fcrdns, verdict: 'warn' },
			})),
		});
		const identity = findings.filter((finding) => finding.check === 'mta.identity');
		expect(identity).toHaveLength(healthy.ips.length);
		for (const finding of identity) {
			expect(finding.ok).toBe(true);
			expect(text(finding)).toContain('GMX and WEB.DE will probably refuse');
		}
	});

	it('fails the exact source IP whose TCP/25 connection is blocked', () => {
		const findings = evaluateMtaHealth({
			...healthy,
			status: 'degraded',
			smtpOutbound: {
				status: 'degraded',
				ips: [
					{ ip: '192.0.2.10', status: 'ok' },
					{ ip: '192.0.2.11', status: 'failed', reason: 'network_unreachable' },
				],
			},
		});
		const failed = findings.filter((finding) => !finding.ok);
		expect(failed).toHaveLength(1);
		expect(text(failed[0])).toContain('192.0.2.11');
		expect(text(failed[0])).toContain('network unreachable');
	});

	it('adds one short provider note when TCP/25 is blocked, and none when it is open', () => {
		const blocked = {
			...healthy,
			status: 'degraded',
			smtpOutbound: {
				status: 'degraded',
				ips: [
					{ ip: '192.0.2.10', status: 'ok' },
					{ ip: '192.0.2.11', status: 'failed', reason: 'timeout' },
				],
			},
		};
		const withHint = evaluateMtaHealth(blocked, { MTA_VPS_PROVIDER: 'digitalocean' });
		const failed = withHint.find((finding) => !finding.ok);
		expect(text(failed)).toContain('DigitalOcean blocks SMTP ports');

		const generic = evaluateMtaHealth(blocked, {});
		expect(text(generic.find((finding) => !finding.ok))).toMatch(/block/i);

		expect(
			evaluateMtaHealth(healthy, { MTA_VPS_PROVIDER: 'digitalocean' }).every(
				(finding) => !text(finding).includes('DigitalOcean')
			)
		).toBe(true);
	});

	it('prints the provider note once however many addresses are blocked', () => {
		const findings = evaluateMtaHealth(
			{
				...healthy,
				status: 'degraded',
				smtpOutbound: {
					status: 'degraded',
					ips: [
						{ ip: '192.0.2.11', status: 'failed', reason: 'timeout' },
						{ ip: '192.0.2.12', status: 'failed', reason: 'timeout' },
						{ ip: '192.0.2.13', status: 'failed', reason: 'timeout' },
					],
				},
			},
			{ MTA_VPS_PROVIDER: 'digitalocean' }
		);
		const nudged = findings.filter((finding) => text(finding).includes('DigitalOcean'));
		expect(nudged).toHaveLength(1);
		expect(text(nudged[0])).toContain('192.0.2.11');
		expect(findings.filter((finding) => text(finding).includes('TCP/25'))).toHaveLength(3);
	});

	it('points a shared NAT egress at the network mode, not at the provider', () => {
		const findings = evaluateMtaHealth(
			{
				...healthy,
				status: 'degraded',
				smtpOutbound: {
					status: 'degraded',
					ips: [
						{ ip: '192.0.2.10', status: 'failed', reason: 'shared_nat_egress' },
						{ ip: '192.0.2.11', status: 'failed', reason: 'shared_nat_egress' },
					],
				},
			},
			{ MTA_VPS_PROVIDER: 'digitalocean' }
		);
		const failed = findings.filter((finding) => !finding.ok);
		expect(failed).toHaveLength(2);
		for (const finding of failed) {
			expect(text(finding)).toContain('shares one NAT egress address');
			expect(text(finding)).toContain('host networking or macvlan');
			expect(text(finding)).not.toContain('DigitalOcean');
			expect(text(finding)).not.toContain('is reachable');
		}
	});

	it('fails closed on an incomplete response', () => {
		const findings = evaluateMtaHealth({ status: 'ok' });
		expect(findings.map((finding) => ({ ...finding, message: text(finding) }))).toEqual([
			{ check: 'mta.health', ok: false, message: 'MTA returned an incomplete health response' },
		]);
	});

	// ── The retry queue's one unowned structure ──
	// A `:delayed` member whose job hash is gone can never be delivered and is
	// removed by nothing. Left unnamed it grows until Redis is OOM-killed.

	it('stays silent about a queue that is merely behind', () => {
		const findings = evaluateMtaHealth({
			...healthy,
			queue: { status: 'behind', delayed: 90_000, overdue: 4_000, sampled: 20, orphaned: 0 },
		});
		expect(findings).toHaveLength(8);
		expect(findings.every((finding) => finding.ok)).toBe(true);
	});

	const withIntake = (waiting: number, full: string[]) => ({
		...healthy,
		queue: {
			status: 'ok',
			waiting,
			intake: Object.fromEntries(
				['personal', 'transactional', 'bulk'].map((mailClass) => [
					mailClass,
					{ waiting: 0, limit: 0, isFull: full.includes(mailClass) },
				])
			),
		},
	});

	it('says nothing about a queue with room, or from an MTA that does not report it', () => {
		expect(evaluateMtaHealth(withIntake(7_999, []))).toHaveLength(8);
		expect(evaluateMtaHealth({ ...healthy, queue: { status: 'ok', waiting: 9 } })).toHaveLength(8);
	});

	it.each([
		[10_000, ['personal', 'transactional', 'bulk'], 'mta.queue_full', 'password resets included'],
		[9_000, ['transactional', 'bulk'], 'mta.queue_full', 'transactional and campaign mail'],
		[8_000, ['bulk'], 'mta.bulk_queue_full', 'other mail is still accepted'],
	] as const)('says which mail a queue of %i refuses', (waiting, full, check, message) => {
		const failed = evaluateMtaHealth(withIntake(waiting, [...full])).filter(({ ok }) => !ok);
		expect(failed.map((finding) => finding.check)).toEqual([check]);
		expect(text(failed[0])).toContain(`${waiting} messages wait`);
		expect(text(failed[0])).toContain(message);
	});

	it('names a delay set holding jobs with no message left to send', () => {
		const findings = evaluateMtaHealth({
			...healthy,
			queue: { status: 'orphaned', delayed: 6_036_169, overdue: 5_000, sampled: 20, orphaned: 20 },
		});
		const failed = findings.filter((finding) => !finding.ok);
		expect(failed).toHaveLength(1);
		expect(text(failed[0])).toContain('20 of 20');
		expect(text(failed[0])).toContain('Redis runs out of memory');
	});
});

/**
 * The installer surface of the pre-flight IP audit: the operator must see the
 * verdict and the delisting path before investing hours in DNS, and an install
 * with no audit at all must stay completely silent (additive-only).
 */
describe('doctor — pre-flight IP audit verdict', () => {
	it('passes and states the verdict for a clean address', () => {
		const findings = evaluateIpAuditReport({
			audits: [
				{
					ip: '203.0.113.10',
					verdict: 'clean',
					confidence: 'high',
					headline: 'This address looks clean and ready to set up.',
					nextAction: 'Continue with DNS setup: publish SPF, DKIM, and DMARC.',
					delisting: [],
				},
			],
		});
		expect(findings).toHaveLength(1);
		expect(findings[0]?.ok).toBe(true);
		expect(text(findings[0])).toContain('203.0.113.10');
		expect(text(findings[0])).toContain('looks clean');
		expect(text(findings[0])).not.toContain('confidence');
	});

	it('shows the zone-specific removal URL and next action for a PBL listing', () => {
		const findings = evaluateIpAuditReport({
			audits: [
				{
					ip: '203.0.113.11',
					verdict: 'action_required',
					confidence: 'high',
					headline: 'This address can work once you fix one thing.',
					nextAction: 'Request a PBL exclusion for this address, or ask your provider to do it.',
					delisting: [
						{
							key: 'spamhaus:pbl',
							label: 'Spamhaus PBL',
							removalUrl: 'https://www.spamhaus.org/pbl/removal/',
						},
					],
				},
			],
		});
		expect(findings).toHaveLength(1);
		// Fixable, so it does not fail the install — but it is never silent.
		expect(findings[0]?.ok).toBe(true);
		expect(text(findings[0])).toContain('PBL exclusion');
		expect(text(findings[0])).toContain('https://www.spamhaus.org/pbl/removal/');
	});

	it('FAILS doctor on an unusable address so the installer cannot proceed silently', () => {
		const findings = evaluateIpAuditReport({
			audits: [
				{
					ip: '203.0.113.12',
					verdict: 'unusable',
					confidence: 'high',
					headline: 'This address will not work for sending mail.',
					nextAction: 'Ask your provider for an address outside this range.',
					delisting: [
						{
							key: 'spamhaus:drop',
							label: 'Spamhaus DROP',
							removalUrl: 'https://www.spamhaus.org/drop/',
						},
					],
				},
			],
		});
		expect(findings[0]?.ok).toBe(false);
		expect(text(findings[0])).toContain('will not work');
		expect(text(findings[0])).toContain('https://www.spamhaus.org/drop/');
	});

	it('names low measurement confidence rather than hiding it', () => {
		const findings = evaluateIpAuditReport({
			audits: [
				{
					ip: '203.0.113.13',
					verdict: 'clean',
					confidence: 'low',
					headline: 'This address looks clean and ready to set up.',
					nextAction: 'Re-run the audit later.',
				},
			],
		});
		expect(findings[0]?.ok).toBe(true);
		expect(text(findings[0])).toContain('measurement confidence: low');
	});

	it('prints nothing when no audit exists, the payload is unreadable, or a row is malformed', () => {
		expect(evaluateIpAuditReport({ audits: [] })).toEqual([]);
		expect(evaluateIpAuditReport({})).toEqual([]);
		expect(evaluateIpAuditReport(null)).toEqual([]);
		expect(evaluateIpAuditReport('not json at all')).toEqual([]);
		expect(evaluateIpAuditReport({ audits: [{ ip: 203 }, { verdict: 'unusable' }] })).toEqual([]);
		// A verdict we do not recognise is ignored rather than reported as broken.
		expect(evaluateIpAuditReport({ audits: [{ ip: '203.0.113.14', verdict: 'weird' }] })).toEqual(
			[]
		);
	});

	it('reports every configured address', () => {
		const findings = evaluateIpAuditReport({
			audits: [
				{ ip: '203.0.113.10', verdict: 'clean', headline: 'ok', confidence: 'high' },
				{ ip: '203.0.113.11', verdict: 'unusable', headline: 'no', confidence: 'high' },
			],
		});
		expect(findings.map((finding) => finding.ok)).toEqual([true, false]);
	});
});

describe('doctor — FCrDNS setup guidance', () => {
	it('fails with the exact desired PTR and provider-specific click path', () => {
		const findings = evaluateMtaIdentityHealth({
			ips: [
				{
					ip: '192.0.2.10',
					fcrdns: {
						verdict: 'fail',
						reason: 'ehlo-mismatch',
						ehlo: 'mail.example.com',
						ptrNames: ['static.clients.your-server.de'],
					},
				},
			],
		});
		expect(findings[0]?.ok).toBe(false);
		expect(text(findings[0])).toContain('Set its PTR exactly to mail.example.com');
		expect(text(findings[0])).toContain('Hetzner Console');
	});
});

/**
 * `/health` reports the verdict the MTA's LAST sweep stored — at boot, then
 * hourly. An operator who fixes a PTR and re-runs the installer would keep
 * failing on that stale `fail` (`docker compose up -d` leaves an unchanged
 * container running, so nothing re-observes), which is why the identity probe
 * asks for a live re-check first and only falls back to the stored verdict.
 */
describe('doctor — identity probe freshness', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
		const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) =>
			handler(String(input), init)
		);
		vi.stubGlobal('fetch', fetchMock);
		return fetchMock;
	}

	const stale = {
		ips: [
			{
				ip: '192.0.2.10',
				fcrdns: {
					verdict: 'fail',
					reason: 'ehlo-mismatch',
					ehlo: 'mail.example.com',
					ptrNames: [],
				},
			},
		],
	};
	const fresh = {
		ips: [
			{
				ip: '192.0.2.10',
				fcrdns: { verdict: 'pass', ehlo: 'mail.example.com', ptrNames: ['mail.example.com'] },
			},
		],
	};

	it('prefers the forced re-check over the stored health verdict', async () => {
		const fetchMock = stubFetch((url) =>
			Response.json(url.endsWith('/identity/recheck') ? fresh : stale)
		);

		const findings = await probeMtaIdentityHealth('http://mta:3100', 'master-key');

		expect(findings[0]?.ok).toBe(true);
		expect(fetchMock.mock.calls[0]?.[0]).toBe('http://mta:3100/identity/recheck');
		expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
			method: 'POST',
			headers: { Authorization: 'Bearer master-key' },
		});
		// The stored verdict is not consulted once a live one is in hand.
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('falls back to /health when the MTA has no re-check route (older image)', async () => {
		const fetchMock = stubFetch((url) =>
			url.endsWith('/identity/recheck')
				? new Response('Not Found', { status: 404 })
				: Response.json(stale)
		);

		const findings = await probeMtaIdentityHealth('http://mta:3100', 'master-key');

		expect(findings[0]?.ok).toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('does not attempt the master-key route without a key', async () => {
		const fetchMock = stubFetch(() => Response.json(stale));

		await probeMtaIdentityHealth('http://mta:3100');

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0]?.[0]).toBe('http://mta:3100/health');
	});
});

/**
 * The verdict quickstart prints about outbound port 25. It reads the same
 * `smtpOutbound` block doctor's TCP/25 rows come from, and it may only call the
 * port blocked when a connect attempt to a resolved MX actually failed: every
 * other failure is a probe that could not answer, which must not read as a
 * blocked port.
 */
describe('doctor — outbound port 25 verdict for quickstart', () => {
	const health = (ips: unknown[], extra: Record<string, unknown> = {}) => ({
		smtpOutbound: { status: 'degraded', targetMx: 'mx.example.net', ips, ...extra },
	});

	it('is open when every sending IP connected', () => {
		expect(
			evaluateOutboundPort25(health([{ ip: '203.0.113.10', status: 'ok', connectMs: 40 }]))
		).toEqual({ status: 'open' });
	});

	it.each(['timeout', 'connection_refused', 'network_unreachable'])(
		'is blocked for the IP whose connect failed with %s',
		(reason) => {
			expect(
				evaluateOutboundPort25(
					health([
						{ ip: '203.0.113.10', status: 'ok' },
						{ ip: '203.0.113.11', status: 'failed', reason },
					])
				)
			).toEqual({ status: 'blocked', ips: ['203.0.113.11'] });
		}
	);

	it.each([
		'shared_nat_egress',
		'source_ip_unavailable',
		'target_resolution_error',
		// Also a resolver error on the MX's own address, so not proof of a block.
		'connection_error',
	])('is unknown, not blocked, for %s', (reason) => {
		expect(
			evaluateOutboundPort25(health([{ ip: '203.0.113.10', status: 'failed', reason }]))
		).toEqual({ status: 'unknown' });
	});

	it.each([
		['no body', undefined],
		['no smtpOutbound block', { status: 'ok' }],
		['no sending IPs', health([])],
		['an unreadable row', health(['203.0.113.10'])],
	])('is unknown for %s', (_label, body) => {
		expect(evaluateOutboundPort25(body)).toEqual({ status: 'unknown' });
	});
});

/**
 * The MTA's `/health` runs a live TCP/25 connect per sending IP when its probe
 * cache is cold, and a silently dropped port only fails once the MTA's own 5s
 * connect timeout runs out. Doctor must wait longer than that, or the blocked
 * port it exists to report reads as an unreachable MTA instead.
 */
describe('doctor — MTA health timeout', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	const blocked = {
		status: 'degraded',
		redis: 'connected',
		worker: { alive: true },
		dns: 'ok',
		emergency: { allIpsBlocked: false },
		ips: [
			{
				ip: '192.0.2.10',
				fcrdns: { verdict: 'pass', ehlo: 'mail.example.com', ptrNames: ['mail.example.com'] },
			},
		],
		smtpOutbound: {
			status: 'degraded',
			ips: [{ ip: '192.0.2.10', status: 'failed', reason: 'timeout' }],
		},
	};

	it('reports a port 25 that times out as blocked, not the MTA as unreachable', async () => {
		vi.useFakeTimers();
		// The MTA answers only once its 5s connect timeout to the remote MX has run
		// out; until then the request is pending, and doctor's abort rejects it.
		let answer: (response: Response) => void = () => {};
		const fetchMock = vi.fn(
			(_input: string | URL, init?: RequestInit) =>
				new Promise<Response>((resolve, reject) => {
					answer = resolve;
					init?.signal?.addEventListener('abort', () =>
						reject(new Error('This operation was aborted'))
					);
				})
		);
		vi.stubGlobal('fetch', fetchMock);

		const pending = probeMtaHealth('http://mta:3100');
		await vi.advanceTimersByTimeAsync(5_500);
		answer(Response.json(blocked));
		const findings = await pending;

		expect(findings.find((finding) => finding.check === 'mta.health')).toBeUndefined();
		const tcp25 = findings.find((finding) => finding.check === 'mta.tcp25');
		expect(tcp25?.ok).toBe(false);
		expect(text(tcp25)).toContain('192.0.2.10 (timeout)');
	});
});

/**
 * The links in verification, password-reset and invitation mail are built from
 * SITE_URL. A terminal install leaves it on localhost, which is right until the
 * box sends mail to people elsewhere; doctor says so once it does.
 */
describe('doctor — public site URL', () => {
	it('fails a localhost SITE_URL on a host that sends mail as a public domain', () => {
		for (const siteUrl of [undefined, 'http://localhost:3000', 'http://127.0.0.1:3000']) {
			const findings = evaluateSiteUrl({
				EHLO_HOSTNAME: 'mail.example.com',
				DEFAULT_FROM_DOMAIN: 'mail.example.com',
				...(siteUrl ? { SITE_URL: siteUrl } : {}),
			});
			expect(findings).toHaveLength(1);
			expect(findings[0]).toMatchObject({ check: 'env.site_url', ok: false });
			expect(text(findings[0])).toContain('owlat env SITE_URL');
		}
	});

	it('also fails it when only a system From address is configured', () => {
		expect(
			evaluateSiteUrl({
				DEFAULT_FROM_EMAIL: 'system@example.com',
				SITE_URL: 'http://localhost:3000',
			})
		).toMatchObject([{ check: 'env.site_url', ok: false }]);
	});

	it('passes a public SITE_URL', () => {
		expect(
			evaluateSiteUrl({ DEFAULT_FROM_DOMAIN: 'example.com', SITE_URL: 'https://owlat.example.com' })
		).toMatchObject([{ check: 'env.site_url', ok: true }]);
	});

	it('says nothing for a local install with no public mail identity', () => {
		expect(evaluateSiteUrl({})).toEqual([]);
		expect(evaluateSiteUrl({ EHLO_HOSTNAME: 'mail.localhost' })).toEqual([]);
	});
});
