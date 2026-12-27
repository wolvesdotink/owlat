/**
 * What the Deliverability Center's verification and loopback actions write.
 *
 * The actions run against a real convex-test database: every mutation goes to
 * the real module, while the auth floor, the read-only context queries, the
 * live observation and the probe send are stubbed, so these tests pin the
 * stored outcome of each path rather than how many mutations produced it.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../../schema';
import type { Id } from '../../_generated/dataModel';
import { deliverabilityTargetKey } from '../checklistEvidence';
import { modules } from './helpers/convexModules';

const observer = vi.hoisted(() => ({ observe: vi.fn() }));
vi.mock('../checklistDeploymentValidators', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	observeDeploymentCheck: observer.observe,
}));

const mtaSts = vi.hoisted(() => ({ txt: vi.fn(), body: vi.fn() }));
vi.mock('../../domains/mtaStsVerify', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	resolveMtaStsTxt: mtaSts.txt,
	fetchMtaStsPolicyBody: mtaSts.body,
}));
// The sweep runs from a cron and resolves the one organization itself.
vi.mock('../../lib/sessionOrganization', async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getSingletonOrganizationId: vi.fn(async () => 'org-checklist-writes'),
}));
vi.mock('../checklistProviderDetection', () => ({
	detectDomainDnsProvider: vi.fn(async () => null),
	dnsProviderObservation: vi.fn(() => []),
}));

import { buildMtaStsPolicy, buildMtaStsTxtValue, mtaStsPolicyId } from '@owlat/shared/mtaStsPolicy';
import { internal } from '../../_generated/api';
import { createTestDomain } from '../../__tests__/factories';
import { retry, sweep, verifyNow } from '../checklistVerification';
import { start } from '../checklistLoopback';

const NOW = Date.UTC(2026, 9, 1, 12, 0, 0);
const ORG = 'org-checklist-writes';
// A deployment check whose interactive run triggers no MTA sync action.
const DEPLOYMENT_ITEM = 'deployment.relay' as const;
const DEPLOYMENT_TARGET = deliverabilityTargetKey(ORG);

type AnyRef = FunctionReference<'query' | 'mutation' | 'action', 'public' | 'internal'>;
type Stubs = Record<string, (args: Record<string, unknown>) => unknown>;

/**
 * An action ctx whose mutations hit the real database. Queries and actions
 * named in `stubs` answer from the stub; other queries are real.
 */
function bridgeCtx(t: TestConvex<typeof schema>, stubs: Stubs) {
	// The refs arrive untyped from the action under test.
	const db = t as unknown as {
		query: (ref: AnyRef, args: Record<string, unknown>) => Promise<unknown>;
		mutation: (ref: AnyRef, args: Record<string, unknown>) => Promise<unknown>;
	};
	const stubbed = (ref: AnyRef, args: Record<string, unknown>) => {
		const stub = stubs[getFunctionName(ref)];
		return stub ? { hit: true as const, value: stub(args) } : { hit: false as const };
	};
	return {
		runQuery: async (ref: AnyRef, args: Record<string, unknown>) => {
			const answer = stubbed(ref, args);
			return answer.hit ? await answer.value : await db.query(ref, args);
		},
		runMutation: (ref: AnyRef, args: Record<string, unknown>) => db.mutation(ref, args),
		runAction: async (ref: AnyRef, args: Record<string, unknown>) => {
			const answer = stubbed(ref, args);
			if (!answer.hit) throw new Error(`unexpected action ${getFunctionName(ref)}`);
			return await answer.value;
		},
	};
}

type Handler = (ctx: unknown, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
const handlerOf = (fn: unknown) => (fn as { _handler: Handler })._handler;

const adminStubs: Stubs = {
	'auth/membership:assertOrgMember': () => ({ organizationId: ORG }),
	'delivery/checklist:getAdminScope': () => ({ organizationId: ORG }),
	'delivery/checklist:getVerificationContext': () => ({}),
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	observer.observe.mockReset();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

const verificationState = (t: TestConvex<typeof schema>) =>
	t.run((ctx) =>
		ctx.db
			.query('deliverabilityVerificationState')
			.withIndex('by_org_target_item', (q) =>
				q.eq('organizationId', ORG).eq('targetKey', DEPLOYMENT_TARGET).eq('itemId', DEPLOYMENT_ITEM)
			)
			.unique()
	);

const evidenceRows = (t: TestConvex<typeof schema>) =>
	t.run((ctx) => ctx.db.query('deliverabilityEvidence').collect());

const scheduledNames = (t: TestConvex<typeof schema>) =>
	t.run(async (ctx) =>
		(await ctx.db.system.query('_scheduled_functions').collect()).map((job) => job.name)
	);

describe('checklist verification writes', () => {
	it('records the observation as evidence and releases the lease', async () => {
		const t = convexTest(schema, modules);
		observer.observe.mockResolvedValue({
			validator: 'deployment.test',
			status: 'pass',
			observedValues: ['observed=1'],
			diagnostic: 'All good.',
		});

		const result = await handlerOf(sweep)(bridgeCtx(t, adminStubs), {
			organizationId: ORG,
			itemId: DEPLOYMENT_ITEM,
		});

		expect(result).toEqual({ accepted: true, status: 'pass' });
		const [evidence, ...others] = await evidenceRows(t);
		expect(others).toEqual([]);
		expect(evidence).toMatchObject({
			organizationId: ORG,
			itemId: DEPLOYMENT_ITEM,
			validator: 'deployment.test',
			status: 'pass',
			observedValues: ['observed=1'],
			diagnostic: 'All good.',
			observedAt: NOW,
		});
		const state = await verificationState(t);
		expect(state).toMatchObject({
			generation: 1,
			retryIndex: 0,
			leaseExpiresAt: NOW,
			currentEvidenceId: evidence!._id,
		});
		expect(state?.nextCheckAt).toBeUndefined();
		expect(await scheduledNames(t)).not.toContain('delivery/checklistVerification:retry');
	});

	it('records an orchestrator warning and schedules a retry when the observation throws', async () => {
		const t = convexTest(schema, modules);
		observer.observe.mockRejectedValue(new Error('resolver exploded'));

		const result = await handlerOf(verifyNow)(bridgeCtx(t, adminStubs), {
			itemId: DEPLOYMENT_ITEM,
		});

		expect(result).toEqual({ accepted: true, status: 'warn' });
		const [evidence] = await evidenceRows(t);
		expect(evidence).toMatchObject({
			validator: 'checklist.orchestrator',
			status: 'warn',
			observedValues: [],
		});
		expect(evidence?.diagnostic).toContain('temporarily unconfirmed');
		const state = await verificationState(t);
		expect(state?.retryIndex).toBe(1);
		expect(state?.nextCheckAt).toBeGreaterThan(NOW);
		expect(await scheduledNames(t)).toContain('delivery/checklistVerification:retry');
	});

	it('writes nothing while another verifier holds the lease', async () => {
		const t = convexTest(schema, modules);
		observer.observe.mockResolvedValue({
			validator: 'deployment.test',
			status: 'pass',
			observedValues: [],
			diagnostic: 'ok',
		});
		await t.run((ctx) =>
			ctx.db.insert('deliverabilityVerificationState', {
				organizationId: ORG,
				itemId: DEPLOYMENT_ITEM,
				targetKey: DEPLOYMENT_TARGET,
				attemptId: 'other-attempt',
				generation: 3,
				retryIndex: 0,
				leaseToken: 'other-lease',
				leaseExpiresAt: NOW + 60_000,
				updatedAt: NOW,
			})
		);

		const result = await handlerOf(verifyNow)(bridgeCtx(t, adminStubs), {
			itemId: DEPLOYMENT_ITEM,
		});

		expect(result).toEqual({ accepted: false });
		expect(observer.observe).not.toHaveBeenCalled();
		expect(await evidenceRows(t)).toEqual([]);
		expect((await verificationState(t))?.attemptId).toBe('other-attempt');
	});

	it('runs a due retry under the generation it was scheduled for', async () => {
		const t = convexTest(schema, modules);
		observer.observe.mockResolvedValue({
			validator: 'deployment.test',
			status: 'fail',
			observedValues: [],
			diagnostic: 'Still broken.',
		});
		await t.run((ctx) =>
			ctx.db.insert('deliverabilityVerificationState', {
				organizationId: ORG,
				itemId: DEPLOYMENT_ITEM,
				targetKey: DEPLOYMENT_TARGET,
				attemptId: 'earlier-attempt',
				generation: 2,
				retryIndex: 1,
				nextCheckAt: NOW - 1,
				leaseToken: 'earlier-lease',
				leaseExpiresAt: NOW - 1,
				updatedAt: NOW - 1,
			})
		);

		const result = await handlerOf(retry)(bridgeCtx(t, adminStubs), {
			organizationId: ORG,
			itemId: DEPLOYMENT_ITEM,
			expectedGeneration: 2,
		});

		expect(result).toEqual({ accepted: true, status: 'fail' });
		const [evidence] = await evidenceRows(t);
		expect(evidence).toMatchObject({ status: 'fail', diagnostic: 'Still broken.' });
		expect(await verificationState(t)).toMatchObject({
			generation: 2,
			currentEvidenceId: evidence!._id,
			leaseExpiresAt: NOW,
		});
	});
});

describe('the tracking domain check', () => {
	const TRACKING_CHECK = 'domains/trackingDomainCheck:checkTrackingDomain';

	/** A failed tracking domain whose next live check passes. */
	async function seedRepairedTrackingDomain(t: TestConvex<typeof schema>) {
		const { domainId, trackingDomainId } = await t.run(async (ctx) => ({
			domainId: await ctx.db.insert(
				'domains',
				createTestDomain({ domain: 'mail.brand.example', status: 'verified' })
			),
			trackingDomainId: await ctx.db.insert('trackingDomains', {
				domain: 'links.mail.brand.example',
				cnameTarget: 'rest.owlat.example',
				isVerified: false,
				lastCheck: { at: NOW - 86_400_000, outcome: 'https_unreachable' },
				createdAt: NOW - 86_400_000,
			}),
		}));
		const check = vi.fn(async (args: Record<string, unknown>) => {
			await t.mutation(internal.domains.trackingDomains.recordTrackingDomainCheck, {
				trackingDomainId,
				domain: 'links.mail.brand.example',
				outcome: 'verified',
			});
			return args;
		});
		const { 'delivery/checklist:getVerificationContext': _real, ...session } = adminStubs;
		return {
			domainId,
			trackingDomainId,
			check,
			ctx: bridgeCtx(t, { ...session, [TRACKING_CHECK]: check }),
		};
	}

	it('runs when an admin asks for a check, and the item reports its fresh verdict', async () => {
		const t = convexTest(schema, modules);
		const { ctx, check, domainId, trackingDomainId } = await seedRepairedTrackingDomain(t);

		const result = await handlerOf(verifyNow)(ctx, { itemId: 'domain.tracking', domainId });

		expect(check).toHaveBeenCalledExactlyOnceWith({ trackingDomainId });
		expect(result).toMatchObject({ accepted: true, status: 'pass' });
	});

	it('is left to its own daily re-check by the sweep', async () => {
		const t = convexTest(schema, modules);
		const { ctx, check, domainId } = await seedRepairedTrackingDomain(t);

		await handlerOf(sweep)(ctx, { organizationId: ORG, itemId: 'domain.tracking', domainId });

		expect(check).not.toHaveBeenCalled();
		const [evidence] = await evidenceRows(t);
		expect(evidence?.observedValues).toContain('last-check=https_unreachable');
	});
});

describe('the scheduled sweep without a session', () => {
	// The daily sweep runs from a cron, where no member is signed in: every
	// read on its path must work without one. Nothing here stubs an auth check.
	it('verifies MTA-STS against the deployment policy', async () => {
		vi.stubEnv('EHLO_HOSTNAME', 'mail.owlat.example');
		const t = convexTest(schema, modules);
		const domainId = await t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', { mtaStsMode: 'enforce', createdAt: Date.now() });
			return ctx.db.insert(
				'domains',
				createTestDomain({ domain: 'sts.example', status: 'verified' })
			);
		});
		const mx = ['mail.owlat.example'];
		mtaSts.txt.mockResolvedValue(buildMtaStsTxtValue(mtaStsPolicyId('enforce', mx)));
		mtaSts.body.mockResolvedValue(buildMtaStsPolicy('enforce', mx));

		const result = await t.action(internal.delivery.checklistVerification.sweep, {
			organizationId: ORG,
			itemId: 'domain.mta_sts',
			domainId,
		});

		expect(result).toMatchObject({ accepted: true, status: 'pass' });
	});
});

describe('loopback probe start writes', () => {
	const sendProbe = vi.fn();

	beforeEach(() => {
		sendProbe.mockReset();
		vi.stubEnv('EMAIL_PROVIDER', 'mta');
		vi.stubEnv('MTA_RETURN_PATH_DOMAIN', 'bounce.owlat.example');
		vi.stubEnv('MTA_WEBHOOK_SECRET', 'loopback-test-secret');
	});

	async function seedDomain(t: TestConvex<typeof schema>): Promise<Id<'domains'>> {
		return await t.run((ctx) =>
			ctx.db.insert('domains', {
				domain: 'probe.example',
				status: 'verified',
				dnsRecords: {},
				providerType: 'mta',
				createdAt: NOW,
				updatedAt: NOW,
			} as never)
		);
	}

	const loopbackStubs: Stubs = {
		...adminStubs,
		'delivery/checklistLoopbackState:getStartContext': () => ({
			allowed: true,
			domain: 'probe.example',
		}),
		'maintenance/systemMail:sendSystemEmail': (args) => sendProbe(args),
	};

	const attempts = (t: TestConvex<typeof schema>) =>
		t.run((ctx) => ctx.db.query('deliverabilityLoopbackAttempts').collect());

	it('stores an accepted probe as awaiting inbound, with its expiry scheduled', async () => {
		const t = convexTest(schema, modules);
		const domainId = await seedDomain(t);
		sendProbe.mockResolvedValue({ providerMessageId: 'probe-message-1' });

		const result = await handlerOf(start)(bridgeCtx(t, loopbackStubs), { domainId });

		expect(result).toEqual({ status: 'awaiting_inbound' });
		const [attempt, ...others] = await attempts(t);
		expect(others).toEqual([]);
		expect(attempt).toMatchObject({
			organizationId: ORG,
			domainId,
			domain: 'probe.example',
			status: 'awaiting_inbound',
			providerMessageId: 'probe-message-1',
			startedAt: NOW,
			expiresAt: NOW + 15 * 60_000,
		});
		expect(sendProbe).toHaveBeenCalledTimes(1);
		expect(String(sendProbe.mock.calls[0]![0].to)).toMatch(
			/^deliverability-probe\+.+@bounce\.owlat\.example$/
		);
		expect(await scheduledNames(t)).toEqual(['delivery/checklistLoopbackState:expire']);
	});

	it('stores a probe the provider refused as failed', async () => {
		const t = convexTest(schema, modules);
		const domainId = await seedDomain(t);
		sendProbe.mockRejectedValue(new Error('provider refused'));

		const result = await handlerOf(start)(bridgeCtx(t, loopbackStubs), { domainId });

		expect(result).toEqual({ status: 'failed' });
		const [attempt] = await attempts(t);
		expect(attempt).toMatchObject({
			status: 'failed',
			detail: 'The configured outbound provider did not accept the probe.',
			completedAt: NOW,
		});
		expect(attempt?.providerMessageId).toBeUndefined();
	});

	it('reports the probe already in flight without sending a second one', async () => {
		const t = convexTest(schema, modules);
		const domainId = await seedDomain(t);
		sendProbe.mockResolvedValue({ providerMessageId: 'probe-message-1' });
		await handlerOf(start)(bridgeCtx(t, loopbackStubs), { domainId });

		const again = await handlerOf(start)(bridgeCtx(t, loopbackStubs), { domainId });

		expect(again).toEqual({ status: 'awaiting_inbound' });
		expect(sendProbe).toHaveBeenCalledTimes(1);
		expect(await attempts(t)).toHaveLength(1);
	});
});

describe('checks that do not apply to the deployment', () => {
	// The built-in mail server is unused: every message type goes out through
	// an SMTP relay, so the mail-server checks say nothing about this install.
	function sendThroughRelayOnly() {
		vi.stubEnv('EMAIL_PROVIDER', 'smtp');
		vi.stubEnv('MTA_API_URL', '');
		vi.stubEnv('SMTP_RELAY_HOST', 'smtp.relay.example');
		vi.stubEnv('SMTP_RELAY_USERNAME', 'relay-user');
		vi.stubEnv('SMTP_RELAY_PASSWORD', 'relay-secret');
	}

	const MAIL_SERVER_ITEM = 'deployment.ptr' as const;

	const scheduledSweeps = (t: TestConvex<typeof schema>) =>
		t.run(async (ctx) =>
			(await ctx.db.system.query('_scheduled_functions').collect())
				.filter((job) => job.name === 'delivery/checklistVerification:sweep')
				.map((job) => (job.args[0] as { itemId: string }).itemId)
		);

	async function seedOpenAlert(t: TestConvex<typeof schema>) {
		return await t.run(async (ctx) => {
			const evidence = (status: 'pass' | 'fail', observedAt: number) =>
				ctx.db.insert('deliverabilityEvidence', {
					organizationId: ORG,
					itemId: MAIL_SERVER_ITEM,
					scopeKind: 'deployment',
					targetKey: DEPLOYMENT_TARGET,
					attemptId: `attempt-${status}`,
					validator: 'mta.ptr',
					status,
					observedValues: [],
					diagnostic: status,
					observedAt,
					createdAt: observedAt,
				});
			const passId = await evidence('pass', NOW - 2 * 86_400_000);
			const failId = await evidence('fail', NOW - 86_400_000);
			await ctx.db.insert('deliverabilityVerificationState', {
				organizationId: ORG,
				itemId: MAIL_SERVER_ITEM,
				targetKey: DEPLOYMENT_TARGET,
				attemptId: 'attempt-fail',
				generation: 2,
				retryIndex: 0,
				leaseToken: 'lease',
				leaseExpiresAt: NOW - 86_400_000,
				currentEvidenceId: failId,
				updatedAt: NOW - 86_400_000,
			});
			return await ctx.db.insert('deliverabilityRegressionAlerts', {
				organizationId: ORG,
				identity: `alert-${MAIL_SERVER_ITEM}`,
				itemId: MAIL_SERVER_ITEM,
				targetKey: DEPLOYMENT_TARGET,
				previousEvidenceId: passId,
				regressedEvidenceId: failId,
				observedAt: NOW - 86_400_000,
				message: 'Reverse DNS regressed after a confirmed pass.',
				emailNotificationState: 'pending',
				createdAt: NOW - 86_400_000,
			});
		});
	}

	it('the sweeps schedule no mail-server check on a relay-only deployment', async () => {
		sendThroughRelayOnly();
		const t = convexTest(schema, modules);
		await t.run((ctx) =>
			ctx.db.insert('domains', createTestDomain({ domain: 'relay.example', status: 'verified' }))
		);

		await t.mutation(internal.delivery.checklistSweepState.schedulePage, {
			mode: 'hourly',
			paginationOpts: { cursor: null, numItems: 5 },
		});
		await t.mutation(internal.delivery.checklistSweepState.schedulePage, {
			mode: 'daily',
			paginationOpts: { cursor: null, numItems: 5 },
		});

		const swept = await scheduledSweeps(t);
		expect(swept).toContain('domain.spf');
		expect(swept).not.toContain('domain.bounce_mx');
		expect(swept).not.toContain('deployment.ptr');
		expect(swept).not.toContain('deployment.port25');
		expect(swept).not.toContain('deployment.dnsbl');
	});

	it('resolves an open alert for a check that stopped applying, with that reason', async () => {
		sendThroughRelayOnly();
		const t = convexTest(schema, modules);
		const alertId = await seedOpenAlert(t);

		await t.mutation(internal.delivery.checklistSweepState.schedulePage, {
			mode: 'hourly',
			paginationOpts: { cursor: null, numItems: 5 },
		});

		expect(await t.run((ctx) => ctx.db.get(alertId))).toMatchObject({
			resolvedAt: NOW,
			resolvedReason: 'not_applicable',
		});
		// Nothing stale stays behind for a later run to be compared against.
		const state = await t.run((ctx) =>
			ctx.db
				.query('deliverabilityVerificationState')
				.withIndex('by_org_target_item', (q) =>
					q
						.eq('organizationId', ORG)
						.eq('targetKey', DEPLOYMENT_TARGET)
						.eq('itemId', MAIL_SERVER_ITEM)
				)
				.unique()
		);
		expect(state?.currentEvidenceId).toBeUndefined();
	});

	it('a manual verify of a mail-server check on a relay-only deployment runs nothing', async () => {
		sendThroughRelayOnly();
		const t = convexTest(schema, modules);
		observer.observe.mockResolvedValue({
			validator: 'mta.ptr',
			status: 'fail',
			observedValues: [],
			diagnostic: 'No PTR record.',
		});

		const result = await handlerOf(verifyNow)(bridgeCtx(t, adminStubs), {
			itemId: MAIL_SERVER_ITEM,
		});

		expect(result).toEqual({ accepted: false });
		expect(observer.observe).not.toHaveBeenCalled();
		expect(await evidenceRows(t)).toEqual([]);
	});

	it('does not alert against a pass from before the check stopped applying', async () => {
		const t = convexTest(schema, modules);
		const observe = (status: 'pass' | 'fail') =>
			observer.observe.mockResolvedValueOnce({
				validator: 'mta.ptr',
				status,
				observedValues: [],
				diagnostic: status,
			});
		const sweepOnce = () =>
			handlerOf(sweep)(bridgeCtx(t, adminStubs), {
				organizationId: ORG,
				itemId: MAIL_SERVER_ITEM,
			});
		observe('pass');
		await sweepOnce();

		// The operator moves to a relay; the next sweep finds the check unused.
		sendThroughRelayOnly();
		await t.mutation(internal.delivery.checklistSweepState.schedulePage, {
			mode: 'hourly',
			paginationOpts: { cursor: null, numItems: 5 },
		});

		// Months later the built-in mail server is back, on a new address.
		vi.unstubAllEnvs();
		vi.setSystemTime(NOW + 90 * 86_400_000);
		observe('fail');
		await sweepOnce();

		const alerts = await t.run((ctx) => ctx.db.query('deliverabilityRegressionAlerts').collect());
		expect(alerts).toEqual([]);
	});
});
