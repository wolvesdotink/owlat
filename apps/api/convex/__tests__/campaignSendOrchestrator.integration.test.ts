/**
 * End-to-end integration tests for the Campaign send orchestrator
 * (module). Exercises the orchestrator action `startCampaignSend`
 * directly via `t.action()` to verify the variant fanout behavior
 * against a real DB.
 *
 * The orchestrator lives in a `'use node'` file. Some downstream calls
 * (workpool enqueue, provider routing) require infrastructure that
 * isn't bootstrapped in convex-test, so these tests focus on the
 * orchestrator's *DB-visible* effects: emailSends row creation, abVariant
 * tagging, cohort/remainder split. The schedule-only side effects are held on
 * fake timers because each orchestrator hop is driven explicitly below.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import {
	createTestCampaign,
	createTestContact,
	createTestEmailSend,
	createTestEmailTemplate,
	createTestTopic,
	createTestDomain,
	createTestBlockedEmail,
	createTestCampaignSender,
	createTestInstanceSettings,
	enableFeatures,
} from './factories';
import type { Id } from '../_generated/dataModel';
import { openWorkspaceDeletionFence } from './helpers/workspaceDeletionFence';
import { readInstanceCounter, writeInstanceCounter } from '../lib/instanceCounters';
import { hashFraction, testFractionForSplit, variantForHash } from '../campaigns/sendVariantSplit';
import { SCHEDULED_START_MAX_WAIT_MS } from '../campaigns/startGate';
import { PREFLIGHT_MESSAGE_KEYS } from '../campaigns/refusalCopy';
import { bumpCampaignStats } from '../campaigns/statShards';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		// The org-wide safety circuit is read per organization.
		getSingletonOrganizationId: vi.fn().mockResolvedValue('org-a'),
	};
});

const allModules = import.meta.glob('../**/*.*s');
// Exclude the same `'use node'` files sendFlow excludes for provider/workpool
// deps; KEEP emails.ts because that's what we want to invoke.
const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			!path.includes('sesActions') &&
			!path.includes('posthog') &&
			!path.includes('delivery/worker.ts') &&
			!path.includes('campaigns/testSend') &&
			!path.includes('delivery/workpool')
	)
);

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	// These tests invoke each walker hop directly. Discard the corresponding
	// runAfter callbacks so no Convex work survives this test environment.
	vi.clearAllTimers();
	vi.useRealTimers();
});

// ─── Setup ──────────────────────────────────────────────────────────────

interface ABFlowData {
	campaignId: Id<'campaigns'>;
	contactIds: Id<'contacts'>[];
}

async function setupAbFlow(
	t: TestConvex<typeof schema>,
	opts: {
		recipientCount: number;
		splitPercentage: number;
		testType?: 'subject' | 'content';
		isABTest?: boolean;
		abTestStatus?: 'pending' | 'testing' | 'winner_selected';
	}
): Promise<ABFlowData> {
	const data: Partial<ABFlowData> & { contactIds: Id<'contacts'>[] } = {
		contactIds: [],
	};

	await t.run(async (ctx) => {
		await ctx.db.insert(
			'domains',
			createTestDomain({
				domain: 'example.com',
				status: 'verified',
				lastVerifiedAt: Date.now(),
			})
		);

		const templateA = await ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({
				status: 'published',
				subject: 'Variant A subject {{firstName}}',
				htmlContent: '<p>Variant A body for {{firstName}}</p>',
				defaultLanguage: 'en',
			})
		);
		const templateB = await ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({
				status: 'published',
				subject: 'Variant B subject {{firstName}}',
				htmlContent: '<p>Variant B body for {{firstName}}</p>',
				defaultLanguage: 'en',
			})
		);

		const topicId = await ctx.db.insert('topics', createTestTopic({ requireDoubleOptIn: false }));

		for (let i = 0; i < opts.recipientCount; i++) {
			const cid = await ctx.db.insert(
				'contacts',
				createTestContact({
					email: `r${i}@example.com`,
					firstName: `First${i}`,
					lastName: `Last${i}`,
					doiStatus: 'not_required',
				})
			);
			data.contactIds.push(cid);
			await ctx.db.insert('contactTopics', {
				contactId: cid,
				topicId,
				addedAt: Date.now(),
			});
		}

		const abTestConfig =
			opts.isABTest === false
				? undefined
				: opts.testType === 'content'
					? {
							testType: 'content' as const,
							splitPercentage: opts.splitPercentage,
							variantBTemplateId: templateB,
							winnerCriteria: 'manual' as const,
						}
					: {
							testType: 'subject' as const,
							splitPercentage: opts.splitPercentage,
							variantBSubject: 'Variant B alt subject {{firstName}}',
							winnerCriteria: 'manual' as const,
						};

		await ctx.db.insert(
			'campaignSenders',
			createTestCampaignSender({ email: 'sender@example.com' })
		);
		data.campaignId = await ctx.db.insert(
			'campaigns',
			createTestCampaign({
				status: 'sending',
				sentAt: Date.now(),
				emailTemplateId: templateA,
				fromEmail: 'sender@example.com',
				fromName: 'Test Sender',
				audience: { kind: 'topic', topicId },
				// Clear faker-randomized subject so the orchestrator uses
				// the template's subject (campaignSubjectOverride logic).
				subject: undefined,
				isABTest: opts.isABTest ?? true,
				abTestConfig,
				abTestStatus: opts.isABTest === false ? undefined : (opts.abTestStatus ?? 'testing'),
			})
		);
	});

	return data as ABFlowData;
}

// Drain the walker by driving its hops manually until the checkpoint flips to
// `done`. The walker self-reschedules via `ctx.scheduler.runAfter`, but
// convex-test doesn't auto-run scheduled functions; calling `resolveCampaignPage`
// directly is the same per-page work, and `createBatch`'s idempotency guard
// makes any overlap with a self-scheduled hop a zero-row no-op.
async function drainWalker(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
	for (let i = 0; i < 100; i++) {
		const result = await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		if (result.done) return;
	}
	throw new Error('drainWalker did not finish within 100 hops');
}

// Compute the EXPECTED phase-1 variant for one contact from the same
// deterministic hash the walker uses — so the tests can assert the exact set
// of cohort members rather than only a statistical fraction.
function expectedPhase1Variant(
	campaignId: Id<'campaigns'>,
	contactId: Id<'contacts'>,
	splitPercentage: number
): 'A' | 'B' | null {
	const tf = testFractionForSplit(splitPercentage);
	return variantForHash(hashFraction(String(campaignId), String(contactId)), tf);
}

function isExpectedRemainder(
	campaignId: Id<'campaigns'>,
	contactId: Id<'contacts'>,
	splitPercentage: number
): boolean {
	const tf = testFractionForSplit(splitPercentage);
	return hashFraction(String(campaignId), String(contactId)) >= tf;
}

async function getSends(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
	return await t.run(async (ctx) =>
		ctx.db
			.query('emailSends')
			.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
			.collect()
	);
}

// ─── First-phase A/B fanout (hash-bucketed streaming walker) ─────────────

describe('Campaign send orchestrator — first-phase A/B variant fanout (hash-bucketed)', () => {
	it('non-AB campaign creates emailSends without abVariant tag (regression guard)', async () => {
		const t = convexTest(schema, modules);
		const data = await setupAbFlow(t, {
			recipientCount: 5,
			splitPercentage: 20,
			isABTest: false,
		});

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await drainWalker(t, data.campaignId);

		const sends = await getSends(t, data.campaignId);
		expect(sends).toHaveLength(5);
		for (const send of sends) expect(send.abVariant).toBeUndefined();

		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('done');
		expect(job?.variantMode).toBe('plain');
		expect(job?.enqueuedCount).toBe(5);
	});

	it('streams ONLY the test cohort, variant-assigned by hash, on a large multi-page audience', async () => {
		const t = convexTest(schema, modules);
		const N = 1200; // > 2 pages of 500
		const splitPercentage = 20; // testFraction 0.4
		const data = await setupAbFlow(t, {
			recipientCount: N,
			splitPercentage,
			testType: 'subject',
			abTestStatus: 'testing',
		});

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await drainWalker(t, data.campaignId);

		const sends = await getSends(t, data.campaignId);

		// EXACT membership: each enqueued send matches the hash-derived variant,
		// and every cohort member (and only cohort members) was enqueued.
		const expectedA = data.contactIds.filter(
			(c) => expectedPhase1Variant(data.campaignId, c, splitPercentage) === 'A'
		);
		const expectedB = data.contactIds.filter(
			(c) => expectedPhase1Variant(data.campaignId, c, splitPercentage) === 'B'
		);
		const expectedCohort = expectedA.length + expectedB.length;

		expect(sends).toHaveLength(expectedCohort);
		expect(sends.filter((s) => s.abVariant === 'A')).toHaveLength(expectedA.length);
		expect(sends.filter((s) => s.abVariant === 'B')).toHaveLength(expectedB.length);

		const sentIds = new Set(sends.map((s) => String(s.contactId)));
		for (const c of expectedA) expect(sentIds.has(String(c))).toBe(true);
		for (const c of expectedB) expect(sentIds.has(String(c))).toBe(true);
		// No remainder member was sent in phase 1.
		for (const c of data.contactIds) {
			if (isExpectedRemainder(data.campaignId, c, splitPercentage)) {
				expect(sentIds.has(String(c))).toBe(false);
			}
		}

		// Cohort fraction ≈ testFraction (0.4) and A/B balance ≈ 50/50 — tolerant.
		expect(Math.abs(expectedCohort / N - 0.4)).toBeLessThan(0.05);
		expect(Math.abs(expectedA.length / expectedCohort - 0.5)).toBeLessThan(0.08);

		// Variant content tags are correct.
		for (const s of sends.filter((x) => x.abVariant === 'A')) {
			expect(s.personalizedSubject).toMatch(/Variant A subject First\d+/);
		}
		for (const s of sends.filter((x) => x.abVariant === 'B')) {
			expect(s.personalizedSubject).toMatch(/Variant B alt subject First\d+/);
		}

		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('done');
		expect(job?.variantMode).toBe('ab_test');
	});

	it('content-test campaign uses variantBTemplateId content for variant B', async () => {
		const t = convexTest(schema, modules);
		const splitPercentage = 30;
		const data = await setupAbFlow(t, {
			recipientCount: 400,
			splitPercentage,
			testType: 'content',
			abTestStatus: 'testing',
		});

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await drainWalker(t, data.campaignId);

		const sends = await getSends(t, data.campaignId);
		const variantB = sends.filter((s) => s.abVariant === 'B');
		expect(variantB.length).toBeGreaterThan(0);
		// Variant B's personalizedSubject comes from variantBTemplate's own
		// subject ("Variant B subject {{firstName}}"), not abTestConfig.variantBSubject.
		for (const send of variantB) {
			expect(send.personalizedSubject).toMatch(/Variant B subject First\d+/);
		}
	});

	it('is deterministic — same campaign+contact lands in the same bucket across runs', async () => {
		const splitPercentage = 20;
		const run = async () => {
			const t = convexTest(schema, modules);
			const data = await setupAbFlow(t, {
				recipientCount: 300,
				splitPercentage,
				testType: 'subject',
				abTestStatus: 'testing',
			});
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
			await drainWalker(t, data.campaignId);
			const sends = await getSends(t, data.campaignId);
			return { campaignId: data.campaignId, sends };
		};

		const r1 = await run();
		// The per-contact assignment is a pure function of (campaignId, contactId),
		// so recomputing it must agree with what the walker enqueued.
		for (const s of r1.sends) {
			const expected = expectedPhase1Variant(r1.campaignId, s.contactId, splitPercentage);
			expect(s.abVariant).toBe(expected);
		}
	});

	it('multi-page resume: re-running a committed page adds zero duplicate cohort rows', async () => {
		const t = convexTest(schema, modules);
		const data = await setupAbFlow(t, {
			recipientCount: 700, // 2 pages
			splitPercentage: 30,
			testType: 'subject',
			abTestStatus: 'testing',
		});

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		// Hop 1 only (page 1's cohort).
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const afterPage1 = (await getSends(t, data.campaignId)).length;
		expect(afterPage1).toBeGreaterThan(0);

		// Simulate a crash that committed sends but rewound the cursor.
		await t.run(async (ctx) => {
			const job = await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.first();
			await ctx.db.patch(job!._id, { cursor: '', enqueuedCount: 0 });
		});

		// Re-run page 1 — createBatch's idempotency guard writes zero new rows.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect((await getSends(t, data.campaignId)).length).toBe(afterPage1);

		// Drain the rest; every cohort member ends up with exactly one row.
		await drainWalker(t, data.campaignId);
		const sends = await getSends(t, data.campaignId);
		expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(sends.length);
	});

	it('abTestStatus=pending does not fan out (cross-machine effect not yet fired)', async () => {
		const t = convexTest(schema, modules);
		const data = await setupAbFlow(t, {
			recipientCount: 10,
			splitPercentage: 20,
			testType: 'subject',
			abTestStatus: 'pending',
		});

		// abTestStatus 'pending' ⇒ resolveAbFanout is null ⇒ this goes through
		// the PLAIN walker (sent uniformly, no variant tag).
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await drainWalker(t, data.campaignId);

		const sends = await getSends(t, data.campaignId);
		expect(sends).toHaveLength(10);
		for (const send of sends) expect(send.abVariant).toBeUndefined();
		const job = await getJob(t, data.campaignId);
		expect(job?.variantMode).toBe('plain');
	});
});

// ─── Second-phase remainder send (winner streams through the walker) ─────

describe('Campaign send orchestrator — sendCampaignWinnerToRemainder', () => {
	it('phase 2 enqueues EXACTLY the remainder with the winning variant; disjoint from phase 1', async () => {
		const t = convexTest(schema, modules);
		const N = 800;
		const splitPercentage = 20;
		const data = await setupAbFlow(t, {
			recipientCount: N,
			splitPercentage,
			testType: 'subject',
			abTestStatus: 'testing',
		});

		// Phase 1: stream the test cohort.
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await drainWalker(t, data.campaignId);
		const phase1Ids = new Set((await getSends(t, data.campaignId)).map((s) => String(s.contactId)));

		// Operator declares winner B.
		await t.run(async (ctx) => {
			await ctx.db.patch(data.campaignId, {
				abTestStatus: 'winner_selected',
				abWinner: 'B',
				abWinnerSelectedAt: Date.now(),
			});
		});

		// Phase 2: resets the job to ab_winner + streams the remainder.
		const result = await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, {
			campaignId: data.campaignId,
		});
		expect(result.scheduled).toBe(true);
		await drainWalker(t, data.campaignId);

		const sends = await getSends(t, data.campaignId);

		// Cohort ∪ remainder = the eligible set; cohort ∩ remainder = ∅.
		const allIds = sends.map((s) => String(s.contactId));
		expect(new Set(allIds).size).toBe(allIds.length); // no dup across phases
		expect(sends).toHaveLength(N);

		const expectedRemainder = data.contactIds.filter((c) =>
			isExpectedRemainder(data.campaignId, c, splitPercentage)
		);
		// Phase-2 rows are exactly the remainder, carrying winner B.
		const winnerSends = sends.filter((s) => !phase1Ids.has(String(s.contactId)));
		expect(winnerSends).toHaveLength(expectedRemainder.length);
		for (const s of winnerSends) {
			expect(s.abVariant).toBe('B');
			expect(s.personalizedSubject).toMatch(/Variant B alt subject First\d+/);
			expect(isExpectedRemainder(data.campaignId, s.contactId, splitPercentage)).toBe(true);
		}
	});

	it('idempotent — re-running phase 2 adds zero new rows', async () => {
		const t = convexTest(schema, modules);
		const data = await setupAbFlow(t, {
			recipientCount: 300,
			splitPercentage: 20,
			testType: 'subject',
			abTestStatus: 'testing',
		});

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await drainWalker(t, data.campaignId);

		await t.run(async (ctx) => {
			await ctx.db.patch(data.campaignId, {
				abTestStatus: 'winner_selected',
				abWinner: 'A',
				abWinnerSelectedAt: Date.now(),
			});
		});

		await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, {
			campaignId: data.campaignId,
		});
		await drainWalker(t, data.campaignId);
		const afterFirst = (await getSends(t, data.campaignId)).length;
		expect(afterFirst).toBe(300); // whole audience now sent across both phases

		// Re-invoke phase 2 — createBatch guard makes it a no-op.
		await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, {
			campaignId: data.campaignId,
		});
		await drainWalker(t, data.campaignId);
		expect((await getSends(t, data.campaignId)).length).toBe(afterFirst);

		const sends = await getSends(t, data.campaignId);
		expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(sends.length);
	});

	it('refuses to run when winner has not been declared (non-AB or pending)', async () => {
		const t = convexTest(schema, modules);
		const data = await setupAbFlow(t, {
			recipientCount: 10,
			splitPercentage: 20,
			testType: 'subject',
			isABTest: false,
		});

		const result = await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, {
			campaignId: data.campaignId,
		});

		expect(result.skipped).toBe(true);
		expect(result.scheduled).toBe(false);
		expect(result.reason).toMatch(/not an A\/B test|winner not declared/);

		const sends = await getSends(t, data.campaignId);
		expect(sends).toHaveLength(0);
	});
});

// ─── Checkpointed send walker (NON-A/B) ────────────────────────────────
//
// These exercise emails.resolveCampaignPage — the cursor-walked, idempotent,
// self-rescheduling page worker — and the campaignSendJobs checkpoint + the
// lifecycle completion guard that holds the campaign in `sending` until the
// walk is `done`.

interface WalkerSetup {
	campaignId: Id<'campaigns'>;
	topicId: Id<'topics'>;
	contactIds: Id<'contacts'>[];
}

// Build a NON-A/B campaign already in `sending` with `n` eligible topic
// members. `emailMaker` lets a test customize each address (for suppression).
async function setupWalker(
	t: TestConvex<typeof schema>,
	n: number,
	emailMaker: (i: number) => string = (i) => `w${i}@example.com`
): Promise<WalkerSetup> {
	const data: Partial<WalkerSetup> & { contactIds: Id<'contacts'>[] } = {
		contactIds: [],
	};
	await t.run(async (ctx) => {
		await ctx.db.insert(
			'domains',
			createTestDomain({ domain: 'example.com', status: 'verified', lastVerifiedAt: Date.now() })
		);
		const template = await ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({
				status: 'published',
				subject: 'Hello {{firstName}}',
				htmlContent: '<p>Body for {{firstName}}</p>',
				defaultLanguage: 'en',
			})
		);
		const topicId = await ctx.db.insert('topics', createTestTopic({ requireDoubleOptIn: false }));
		data.topicId = topicId;
		for (let i = 0; i < n; i++) {
			const cid = await ctx.db.insert(
				'contacts',
				createTestContact({
					email: emailMaker(i),
					firstName: `First${i}`,
					doiStatus: 'not_required',
				})
			);
			data.contactIds.push(cid);
			await ctx.db.insert('contactTopics', { contactId: cid, topicId, addedAt: Date.now() });
		}
		await ctx.db.insert(
			'campaignSenders',
			createTestCampaignSender({ email: 'sender@example.com' })
		);
		data.campaignId = await ctx.db.insert(
			'campaigns',
			createTestCampaign({
				status: 'sending',
				sentAt: Date.now(),
				emailTemplateId: template,
				fromEmail: 'sender@example.com',
				fromName: 'Test Sender',
				audience: { kind: 'topic', topicId },
				subject: undefined,
				isABTest: false,
			})
		);
	});
	return data as WalkerSetup;
}

async function getJob(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
	return await t.run(async (ctx) =>
		ctx.db
			.query('campaignSendJobs')
			.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
			.first()
	);
}

async function countSends(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
	return await t.run(
		async (ctx) =>
			(
				await ctx.db
					.query('emailSends')
					.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
					.collect()
			).length
	);
}

describe('startCampaignSend — fire-time guard', () => {
	it('skips a still-scheduled campaign whose scheduledAt is in the future (stale reschedule hop)', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		// Simulate reschedule-to-later: scheduledAt is in the future, but the
		// original (pre-reschedule) hop fires now and must not send early.
		await t.run(async (ctx) => {
			await ctx.db.patch(data.campaignId, {
				status: 'scheduled' as const,
				scheduledAt: Date.now() + 60 * 60 * 1000,
			});
		});

		const result = await t.action(internal.campaigns.send.startCampaignSend, {
			campaignId: data.campaignId,
		});

		expect(result.skipped).toBe(true);
		expect(result.reason).toMatch(/not yet due/i);
		expect(await countSends(t, data.campaignId)).toBe(0);
		const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(campaign?.status).toBe('scheduled'); // not transitioned to sending
	});
});

// The org-wide safety circuit, as the MTA snapshot writes it: a fresh
// `breaker_open` signal on the stream-less `all` row holds every send.
async function openDeliveryCircuit(t: TestConvex<typeof schema>): Promise<void> {
	const now = Date.now();
	await t.run(async (ctx) => {
		await ctx.db.insert('deliverabilityRouteStates', {
			organizationId: 'org-a',
			destinationProvider: 'all',
			isFallbackActive: true,
			signals: [{ source: 'breaker_open', severity: 'critical', observedAt: now }],
			fallbackActiveSince: now,
			snapshotGeneratedAt: now,
			expiresAt: now + 86_400_000,
			updatedAt: now,
		});
	});
}

async function closeDeliveryCircuit(t: TestConvex<typeof schema>): Promise<void> {
	await t.run(async (ctx) => {
		for (const row of await ctx.db.query('deliverabilityRouteStates').collect()) {
			await ctx.db.delete(row._id);
		}
	});
}

async function makeScheduled(
	t: TestConvex<typeof schema>,
	campaignId: Id<'campaigns'>,
	scheduledAt: number
): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.patch(campaignId, {
			status: 'scheduled' as const,
			scheduledAt,
			sentAt: undefined,
		});
	});
}

async function pendingNotices(t: TestConvex<typeof schema>) {
	return await t.run(async (ctx) =>
		(await ctx.db.system.query('_scheduled_functions').collect())
			.filter((job) => job.name === 'marketing/notifications:fanOut')
			.map((job) => (job.args[0] as { event: { kind: string; campaignId?: string } }).event)
	);
}

describe('startCampaignSend — a scheduled start that cannot go ahead', () => {
	it('a refusal at fire time sends the campaign back to draft with the reason, and notifies', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		const scheduledAt = Date.now() - 60_000;
		await makeScheduled(t, data.campaignId, scheduledAt);
		// The sending domain was removed after the schedule was accepted.
		await t.run(async (ctx) => {
			for (const row of await ctx.db.query('domains').collect()) await ctx.db.delete(row._id);
		});

		const result = await t.action(internal.campaigns.send.startCampaignSend, {
			campaignId: data.campaignId,
		});

		expect(result.skipped).toBe(true);
		expect(await countSends(t, data.campaignId)).toBe(0);
		const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(campaign?.status).toBe('draft');
		expect(campaign?.startRefusal).toMatchObject({
			reason: 'domain_not_verified',
			messageKey: PREFLIGHT_MESSAGE_KEYS.domain_not_verified.missing,
			messageParams: { domain: 'example.com' },
			scheduledAt,
		});
		expect(await pendingNotices(t)).toContainEqual({
			kind: 'campaign_not_started',
			campaignId: data.campaignId,
			refusedAt: campaign?.startRefusal?.refusedAt,
		});
	});

	it('scheduling the campaign again clears the recorded refusal', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		await makeScheduled(t, data.campaignId, Date.now() - 60_000);
		await t.run(async (ctx) => {
			for (const row of await ctx.db.query('domains').collect()) await ctx.db.delete(row._id);
		});
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		await t.mutation(internal.campaigns.lifecycle.transition, {
			campaignId: data.campaignId,
			input: { to: 'scheduled', at: Date.now(), scheduledAt: Date.now() + 60 * 60 * 1000 },
			userId: 'test-user',
		});

		const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(campaign?.status).toBe('scheduled');
		expect(campaign?.startRefusal).toBeUndefined();
	});

	it('an open safety circuit at fire time holds the start, which later sends exactly once', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 3);
		const scheduledAt = Date.now() - 60_000;
		await makeScheduled(t, data.campaignId, scheduledAt);
		await openDeliveryCircuit(t);

		const held = await t.action(internal.campaigns.send.startCampaignSend, {
			campaignId: data.campaignId,
		});
		expect(held.skipped).toBe(true);
		expect(held.reason).toMatch(/safety circuit/i);
		const waiting = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(waiting?.status).toBe('scheduled');
		expect(waiting?.startRefusal).toBeUndefined();
		// The wait is on the campaign, so its pages can say why it has not started.
		expect(waiting?.startHold).toEqual({
			reason: 'delivery_on_hold',
			scheduledAt,
			givesUpAt: scheduledAt + SCHEDULED_START_MAX_WAIT_MS,
		});
		expect(await getJob(t, data.campaignId)).toBeNull();

		await closeDeliveryCircuit(t);
		// The per-minute tick and the lifecycle's own hop may both fire.
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		expect((await getJob(t, data.campaignId))?.phase).toBe('done');
		expect(await countSends(t, data.campaignId)).toBe(3);
		// Started: the wait is over and no page still reports it.
		expect((await t.run(async (ctx) => ctx.db.get(data.campaignId)))?.startHold).toBeUndefined();
	});

	it('a second held tick leaves the recorded wait as it is', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		await makeScheduled(t, data.campaignId, Date.now() - 60_000);
		await openDeliveryCircuit(t);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		const first = await t.run(async (ctx) => ctx.db.get(data.campaignId));

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		const second = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(second?.startHold).toEqual(first?.startHold);
		expect(second?.updatedAt).toBe(first?.updatedAt);
	});

	it('unscheduling a waiting campaign clears its recorded wait', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		await makeScheduled(t, data.campaignId, Date.now() - 60_000);
		await openDeliveryCircuit(t);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		await t.mutation(internal.campaigns.lifecycle.transition, {
			campaignId: data.campaignId,
			input: { to: 'draft', at: Date.now() },
			userId: 'test-user',
		});

		const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(campaign?.status).toBe('draft');
		expect(campaign?.startHold).toBeUndefined();
	});

	it('a mail server that cannot deliver holds the start rather than refusing it outright', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		const prev = { ...process.env };
		process.env['EMAIL_PROVIDER'] = 'mta';
		process.env['MTA_API_URL'] = 'http://mta:3100';
		process.env['MTA_API_KEY'] = 'test-key';
		try {
			await t.run(async (ctx) => {
				await writeInstanceCounter(ctx, 'mtaHealth', {
					mtaHealth: { status: 'unreachable', observedAt: Date.now() },
				});
			});
			await makeScheduled(t, data.campaignId, Date.now() - 60_000);

			const held = await t.action(internal.campaigns.send.startCampaignSend, {
				campaignId: data.campaignId,
			});
			expect(held.reason).toMatch(/waiting for delivery/i);
			const waiting = await t.run(async (ctx) => ctx.db.get(data.campaignId));
			expect(waiting?.status).toBe('scheduled');
			expect(waiting?.startHold?.reason).toBe('mail_server_not_ready');

			// The same server, still down once the wait is over: now it is a refusal.
			await makeScheduled(t, data.campaignId, Date.now() - SCHEDULED_START_MAX_WAIT_MS - 60_000);
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
			const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
			expect(campaign?.status).toBe('draft');
			expect(campaign?.startRefusal?.messageKey).toBe(
				PREFLIGHT_MESSAGE_KEYS.mail_server_not_ready.unreachable
			);
		} finally {
			for (const key of ['EMAIL_PROVIDER', 'MTA_API_URL', 'MTA_API_KEY']) {
				if (prev[key] === undefined) delete process.env[key];
				else process.env[key] = prev[key];
			}
		}
	});

	it('a send that already started is prepared even if the mail server stopped delivering meanwhile', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		await t.run(async (ctx) => {
			await writeInstanceCounter(ctx, 'mtaHealth', {
				mtaHealth: { status: 'unreachable', observedAt: Date.now() },
			});
		});

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// Refused here, the campaign would sit in `sending` with no send job and
		// nothing to resume it; the page hop and the MTA queue hold the mail.
		expect((await getJob(t, data.campaignId))?.phase).toBe('resolving');
	});

	it('a hold that outlasts the wait gives up visibly', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		await makeScheduled(t, data.campaignId, Date.now() - SCHEDULED_START_MAX_WAIT_MS - 60_000);
		await openDeliveryCircuit(t);

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(campaign?.status).toBe('draft');
		expect(campaign?.startRefusal).toMatchObject({
			reason: 'delivery_on_hold',
			messageKey: PREFLIGHT_MESSAGE_KEYS.delivery_on_hold.default,
		});
		expect(await countSends(t, data.campaignId)).toBe(0);
	});

	it('a wait that ends in a refusal leaves only the refusal on the campaign', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 2);
		const scheduledAt = Date.now() - 60_000;
		await makeScheduled(t, data.campaignId, scheduledAt);
		await openDeliveryCircuit(t);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		// The wait runs out with the circuit still open (a fresh signal).
		vi.setSystemTime(scheduledAt + SCHEDULED_START_MAX_WAIT_MS + 60_000);
		await closeDeliveryCircuit(t);
		await openDeliveryCircuit(t);

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		const campaign = await t.run(async (ctx) => ctx.db.get(data.campaignId));
		expect(campaign?.status).toBe('draft');
		expect(campaign?.startRefusal?.reason).toBe('delivery_on_hold');
		expect(campaign?.startHold).toBeUndefined();
	});
});

describe('Campaign send walker — a routing hold mid-walk', () => {
	it('an open safety circuit holds the hop without throwing, and the walk resumes exactly once', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 3);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await openDeliveryCircuit(t);

		const held = await t.action(internal.campaigns.send.resolveCampaignPage, {
			campaignId: data.campaignId,
		});

		expect(held).toEqual({ done: false, pageEnqueued: 0 });
		expect(await countSends(t, data.campaignId)).toBe(0);
		expect((await getJob(t, data.campaignId))?.phase).toBe('resolving');
		const retries = await t.run(async (ctx) =>
			(await ctx.db.system.query('_scheduled_functions').collect()).filter(
				(job) => job.name === 'campaigns/send:resolveCampaignPage' && job.state.kind === 'pending'
			)
		);
		expect(retries.length).toBeGreaterThan(0);

		await closeDeliveryCircuit(t);
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		expect((await getJob(t, data.campaignId))?.phase).toBe('done');
		expect(await countSends(t, data.campaignId)).toBe(3);
	});
});

describe('Campaign send walker — multi-page resume', () => {
	it('walks > PAGE_SIZE across pages: cursor advances, enqueuedCount grows, one row per eligible', async () => {
		const t = convexTest(schema, modules);
		const N = 1100; // > 2 pages of 500
		const data = await setupWalker(t, N);

		// PREP: open the checkpoint + schedule the first hop.
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// One row created so far? No — startCampaignSend only scheduled the hop.
		expect(await countSends(t, data.campaignId)).toBe(0);
		const job0 = await getJob(t, data.campaignId);
		expect(job0?.phase).toBe('resolving');
		expect(job0?.cursor).toBe('');

		// Hop 1.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const job1 = await getJob(t, data.campaignId);
		expect(job1?.phase).toBe('resolving');
		expect(job1?.cursor).not.toBe(''); // advanced
		expect(job1?.enqueuedCount).toBe(500);
		expect(await countSends(t, data.campaignId)).toBe(500);

		// Hop 2.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const job2 = await getJob(t, data.campaignId);
		expect(job2?.enqueuedCount).toBe(1000);
		expect(await countSends(t, data.campaignId)).toBe(1000);

		// Hop 3 — last page (100), flips to done.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const job3 = await getJob(t, data.campaignId);
		expect(job3?.phase).toBe('done');
		expect(job3?.enqueuedCount).toBe(N);
		expect(await countSends(t, data.campaignId)).toBe(N);

		// Exactly one emailSends row per contact — no dup, no drop.
		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(N);
		});
	});
});

describe('Campaign send walker — idempotent enqueue (exactly-once)', () => {
	it('re-running a committed page from a reset cursor adds zero new rows', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 600);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// Hop 1 commits page 1 (500 rows) and advances the cursor.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(500);

		// Simulate a crash that committed the sends but NOT the cursor: rewind
		// the cursor to '' so the next hop re-resolves page 1.
		await t.run(async (ctx) => {
			const job = await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.first();
			await ctx.db.patch(job!._id, { cursor: '', enqueuedCount: 0 });
		});

		// Re-run page 1 — createBatch's by_campaign_and_contact guard skips every
		// already-sent contact, so zero new rows are written.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(500);
	});

	it('double-running the SAME cursor gives one row per contact', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 10);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// First hop: whole 10-member audience fits in one page → done, 10 rows.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(10);

		// Force the job back to resolving at cursor '' and re-run — still 10.
		await t.run(async (ctx) => {
			const job = await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.first();
			await ctx.db.patch(job!._id, { phase: 'resolving', cursor: '' });
		});
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(10);

		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(10);
		});
	});
});

describe('Campaign send walker — completion guard', () => {
	it('crash mid-walk: campaign is NOT sent while resolving; finishes once done', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 600); // 2 pages
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// Run ONLY page 1 (no draining of the rescheduled hop).
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect((await getJob(t, data.campaignId))?.phase).toBe('resolving');

		// All page-1 sends reach a terminal status and the per-send reconcile
		// runs — but the guard MUST keep the campaign in `sending` because the
		// walk has not finished (page 2 not yet enqueued).
		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			for (const s of sends) await ctx.db.patch(s._id, { status: 'sent', sentAt: Date.now() });
		});
		await t.mutation(internal.campaigns.lifecycle.reconcileCampaignCompletion, {
			campaignId: data.campaignId,
		});
		await t.run(async (ctx) => {
			const c = await ctx.db.get(data.campaignId);
			expect(c?.status).toBe('sending'); // guard held it
		});

		// Finish the walk (page 2), terminalize its sends, reconcile → sent.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect((await getJob(t, data.campaignId))?.phase).toBe('done');
		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			for (const s of sends) await ctx.db.patch(s._id, { status: 'sent', sentAt: Date.now() });
		});
		await t.mutation(internal.campaigns.lifecycle.reconcileCampaignCompletion, {
			campaignId: data.campaignId,
		});
		await t.run(async (ctx) => {
			const c = await ctx.db.get(data.campaignId);
			expect(c?.status).toBe('sent');
		});
	});

	it('premature-completion guard: terminal page-1 sends + reconcile cron before phase=done keeps it sending', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 600);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId }); // page 1 only

		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			for (const s of sends) await ctx.db.patch(s._id, { status: 'sent', sentAt: Date.now() });
		});

		// The safety-net cron sweeps every `sending` campaign — it must respect
		// the same guard and NOT complete this one.
		const result = await t.mutation(internal.campaigns.lifecycle.reconcileSendingCampaigns, {});
		expect(result.completed).toBe(0);
		await t.run(async (ctx) => {
			const c = await ctx.db.get(data.campaignId);
			expect(c?.status).toBe('sending');
		});
	});
});

describe('Campaign send walker — empty audience', () => {
	it('an empty audience flips the campaign straight to sent with 0 enqueued', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 0); // topic with no members
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('done');
		expect(job?.enqueuedCount).toBe(0);
		expect(await countSends(t, data.campaignId)).toBe(0);
		await t.run(async (ctx) => {
			const c = await ctx.db.get(data.campaignId);
			expect(c?.status).toBe('sent');
		});
	});
});

describe('Campaign send walker — suppression mid-run', () => {
	it('a contact suppressed after page 1 is excluded when its page is resolved', async () => {
		const t = convexTest(schema, modules);
		// 600 members → 2 pages. Block one address that lands on page 2.
		const data = await setupWalker(t, 600);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// Page 1 (first 500). Then suppress a page-2 member before page 2 runs.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(500);

		// Block contact index 550 (on page 2). Its email is `w550@example.com`.
		await t.run(async (ctx) => {
			await ctx.db.insert('blockedEmails', createTestBlockedEmail({ email: 'w550@example.com' }));
		});

		// Page 2 resolves with the suppression applied → 99 of the remaining 100.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect((await getJob(t, data.campaignId))?.phase).toBe('done');
		expect(await countSends(t, data.campaignId)).toBe(599);

		await t.run(async (ctx) => {
			const blocked = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			expect(blocked.map((s) => s.contactEmail)).not.toContain('w550@example.com');
		});
	});
});

// ─── Watchdog: re-drive a stranded walk ────────────────────────────────────
// resolveCampaignPage self-reschedules ONLY at the end of a successful hop, so a
// throw before that (transient runQuery/OCC error, or the fail-closed no-provider
// route check) halts the walk with the job stuck in `resolving` and every
// recipient past the last committed cursor undelivered. `redriveStuckSendJobs`
// (the `reconcile stuck campaign sends` cron) resumes such a walk from its
// checkpoint — idempotently, so no dupes and no drops.
describe('Campaign send walker — stuck-walk watchdog (redriveStuckSendJobs)', () => {
	async function makeJobStale(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
		await t.run(async (ctx) => {
			const job = await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
				.first();
			// 11 minutes without progress — past the 10-minute staleness threshold.
			await ctx.db.patch(job!._id, { updatedAt: Date.now() - 11 * 60 * 1000 });
		});
	}

	it('a hop that stopped mid-walk is re-driven and the remaining recipients enqueue exactly once', async () => {
		const t = convexTest(schema, modules);
		const N = 600; // 2 pages of 500
		const data = await setupWalker(t, N);

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// Page 1 commits 500 rows and advances the cursor. Then the hop that
		// SHOULD have run page 2 throws before rescheduling itself — simulated by
		// simply NOT draining the rescheduled hop and letting the checkpoint go
		// stale. The walk is now stranded in `resolving`.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(500);
		expect((await getJob(t, data.campaignId))?.phase).toBe('resolving');
		await makeJobStale(t, data.campaignId);

		// Watchdog finds exactly this one stranded walk and re-schedules a hop.
		const result = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
		expect(result.redriven).toBe(1);

		// convex-test does not auto-run scheduled functions; drive the hop the
		// watchdog enqueued. It resumes from the committed cursor → page 2 (100).
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('done');
		expect(job?.enqueuedCount).toBe(N);
		// Every recipient delivered exactly once — no drop, no dupe.
		expect(await countSends(t, data.campaignId)).toBe(N);
		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(N);
		});
	});

	it('does NOT re-drive a stranded walk while a workspace deletion runs', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 600);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await makeJobStale(t, data.campaignId);
		// The deletion cancelled the walk's next hop and holds the fence.
		await t.run(openWorkspaceDeletionFence);
		const scheduledBefore = await t.run(
			async (ctx) => (await ctx.db.system.query('_scheduled_functions').collect()).length
		);

		const result = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
		expect(result.redriven).toBe(0);
		expect(
			await t.run(
				async (ctx) => (await ctx.db.system.query('_scheduled_functions').collect()).length
			)
		).toBe(scheduledBefore);
	});

	it('does NOT re-drive a walk that is still making progress (fresh updatedAt)', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 600);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		// Page 1 just ran — updatedAt is fresh, the reschedule is still in flight.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		const result = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
		expect(result.redriven).toBe(0);
	});

	it('does NOT re-drive a completed (phase=done) walk even when stale', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 10); // single page → done
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect((await getJob(t, data.campaignId))?.phase).toBe('done');
		await makeJobStale(t, data.campaignId);

		const result = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
		expect(result.redriven).toBe(0);
	});

	// The fail-closed no-provider defer path reschedules its OWN hop after a
	// backoff. It must also refresh `updatedAt` (via `touchSendJob`) so that
	// single self-reschedule chain owns the retry loop: otherwise the row's
	// `updatedAt` stays frozen while the provider is missing and the watchdog
	// piles a fresh redundant re-drive on top of the chain on every tick.
	it('the no-provider defer refreshes updatedAt so the watchdog does not re-drive on top of the self-reschedule chain', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 600);
		// Prep + createSendJob happen with a provider configured (baseline env).
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });

		// Age the job past the staleness threshold to prove the refresh matters:
		// if the no-provider hop did NOT touch updatedAt, the row would remain
		// stale and the watchdog below would re-drive it.
		await makeJobStale(t, data.campaignId);

		// Provider removed between schedule and this hop → resolveSendRoute → null.
		const savedProvider = process.env['EMAIL_PROVIDER'];
		delete process.env['EMAIL_PROVIDER'];
		try {
			await t.action(internal.campaigns.send.resolveCampaignPage, {
				campaignId: data.campaignId,
			});

			// Fail-closed: nothing dispatched, cursor untouched, still resolving.
			expect(await countSends(t, data.campaignId)).toBe(0);
			const job = await getJob(t, data.campaignId);
			expect(job?.phase).toBe('resolving');
			// The defer touched updatedAt back to "now" — no longer stale.
			expect(job!.updatedAt).toBeGreaterThan(Date.now() - 60 * 1000);

			// Watchdog leaves the freshly-touched row alone: the self-reschedule
			// chain owns the retry, so no redundant re-drive is stacked on it.
			const result = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
			expect(result.redriven).toBe(0);
		} finally {
			if (savedProvider !== undefined) process.env['EMAIL_PROVIDER'] = savedProvider;
		}

		// Backstop still holds: if the self-reschedule chain truly dies (updatedAt
		// goes stale again), the watchdog re-drives exactly this one job.
		await makeJobStale(t, data.campaignId);
		const backstop = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
		expect(backstop.redriven).toBe(1);
	});
});

// ─── The MULTI-DAY SEND PLAN, through the real walker ───────────────────────
// The pure planner has its own suite (`campaigns/__tests__/multiDaySendPlan`).
// What is asserted HERE is the half that only exists in `resolveCampaignPage`:
// the enqueue narrowed to today's slice, the park at the next UTC boundary, the
// checkpoint it writes, the watchdog's blindness to a parked walk, the resume
// on the following day, and a capacity change mid-plan.
describe('Campaign send walker — the multi-day send plan (P3-7)', () => {
	const DAY_MS = 24 * 60 * 60 * 1000;

	/**
	 * One active, day-1 campaign IP with `dailyCap` sends left today. Mail queued
	 * before it has gone out: what still waits would come off today's slice.
	 */
	async function seedCapacity(t: TestConvex<typeof schema>, dailyCap: number) {
		await t.run(async (ctx) => {
			const existing = await ctx.db.query('warmingState').first();
			const row = {
				phase: 'ramp',
				totalDailyCap: dailyCap,
				totalSentToday: 0,
				ipCount: 1,
				ips: [
					{
						ip: '203.0.113.10',
						phase: 'ramp',
						currentDay: 1,
						dailyCap,
						sentToday: 0,
						bounceRate: 0,
						deferralRate: 0,
						pool: 'campaign',
						active: true,
					},
				],
				syncedAt: Date.now(),
			};
			if (existing) await ctx.db.patch(existing._id, row);
			else await ctx.db.insert('warmingState', row);
			for (const send of await ctx.db.query('emailSends').collect()) {
				if (send.status === 'queued') {
					await ctx.db.patch(send._id, { status: 'sent', sentAt: Date.now() });
				}
			}
		});
	}

	async function scoreContacts(t: TestConvex<typeof schema>, scores: readonly number[]) {
		await t.run(async (ctx) => {
			const contacts = await ctx.db.query('contacts').collect();
			contacts.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));
			for (const [index, contact] of contacts.entries()) {
				const score = scores[index];
				if (score !== undefined) await ctx.db.patch(contact._id, { engagementScore: score });
			}
		});
	}

	it('enqueues exactly today’s slice, in ENGAGEMENT ORDER, and parks at the next cap window', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 6);
		await seedCapacity(t, 2);
		// w0..w5 in index order. The high pass finds w1, the medium one w2.
		await scoreContacts(t, [10, 90, 50, 40, 30, 20]);

		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		// EXACTLY today's slice — not the page size, and not the audience.
		expect(await countSends(t, data.campaignId)).toBe(2);
		const afterDayOne = await getJob(t, data.campaignId);
		expect(afterDayOne?.phase).toBe('resolving');
		expect(afterDayOne?.enqueuedToday).toBe(2);
		expect(afterDayOne?.planDayIndex).toBe(0);
		expect(afterDayOne?.planTotalDays).toBeGreaterThan(1);
		// The plan COVERS this audience and the checkpoint says so: the progress
		// line reads truncation from the row, never from the row's length.
		expect(afterDayOne?.isPlanTruncated).toBe(false);

		const order = await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			return sends.map((s) => s.contactEmail);
		});
		expect(order).toEqual(['w1@example.com', 'w2@example.com']);

		// The NEXT hop finds the budget spent and parks at the UTC boundary.
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		expect(await countSends(t, data.campaignId)).toBe(2);
		const parked = await getJob(t, data.campaignId);
		expect(parked?.phase).toBe('resolving');
		expect(parked?.resumeAt).toBe(Math.floor(Date.now() / DAY_MS) * DAY_MS + DAY_MS);
	});

	it('a PARKED walk is invisible to the stuck-walk watchdog', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 6);
		await seedCapacity(t, 2);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		// A park lasts up to ~24h — far past the 10-minute staleness threshold. If
		// the watchdog re-drove it, each re-drive would park it again and schedule
		// ANOTHER resume hop for the same instant.
		await t.run(async (ctx) => {
			const job = await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.first();
			await ctx.db.patch(job!._id, { updatedAt: Date.now() - 11 * 60 * 1000 });
		});
		expect((await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {})).redriven).toBe(
			0
		);

		// And the park is not permanent: once its instant has passed, a walk that
		// never woke up is re-driven exactly as any other stranded one.
		vi.setSystemTime(new Date(Date.now() + DAY_MS));
		expect((await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {})).redriven).toBe(
			1
		);
	});

	// A PARKED ROW MUST LEAVE THE WATCHDOG'S STALE RANGE, not merely be skipped
	// inside it. `redriveStuckSendJobs` pages `by_phase_updatedAt` and takes 50
	// rows BEFORE it skips parked ones, so a park that kept a park-time
	// `updatedAt` would sit in that range for the whole ~24h it waits — and enough
	// concurrent parked walks fill the page entirely, so a genuinely stranded walk
	// is never reached. The park therefore stamps the RESUME INSTANT.
	it('a crowd of parked walks does not starve a genuinely stuck walk of its re-drive', async () => {
		const t = convexTest(schema, modules);
		const stuck = await setupWalker(t, 600);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: stuck.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: stuck.campaignId });
		// This one is genuinely stranded mid-walk: stale, resolving, not parked.
		await t.run(async (ctx) => {
			const job = await ctx.db
				.query('campaignSendJobs')
				.withIndex('by_campaign', (q) => q.eq('campaignId', stuck.campaignId))
				.first();
			await ctx.db.patch(job!._id, { updatedAt: Date.now() - 11 * 60 * 1000 });
		});

		// Sixty PARKED walks, all older than the staleness threshold — more than the
		// watchdog's page of 50, and every one of them ahead of the stranded walk in
		// `updatedAt` order if the park had back-dated them.
		const now = Date.now();
		const audience = (await getJob(t, stuck.campaignId))!.audience;
		await t.run(async (ctx) => {
			for (let index = 0; index < 60; index += 1) {
				const campaignId = await ctx.db.insert('campaigns', {
					name: `parked-${index}`,
					status: 'sending',
					createdAt: now,
					updatedAt: now,
				});
				await ctx.db.insert('campaignSendJobs', {
					campaignId,
					phase: 'resolving',
					variantMode: 'plain',
					cursor: '',
					audience,
					enqueuedCount: 0,
					totalCandidates: 0,
					resumeAt: now + 12 * 60 * 60 * 1000,
					// What `recordSendPlanDay` now writes for a park: the resume
					// instant, which keeps the row out of `updatedAt < cutoff`.
					updatedAt: now + 12 * 60 * 60 * 1000,
					startedAt: now - 60 * 60 * 1000,
				});
			}
		});

		const result = await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {});
		// The stranded walk is found and re-driven; no parked row is.
		expect(result.redriven).toBe(1);
	});

	it('the park stamps the RESUME INSTANT on updatedAt so the row leaves the stale range', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 6);
		await seedCapacity(t, 2);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		const parked = await getJob(t, data.campaignId);
		expect(parked?.resumeAt).toBeDefined();
		expect(parked?.updatedAt).toBe(parked?.resumeAt);
		// A hop that makes progress clears both again.
		vi.setSystemTime(new Date(Date.now() + DAY_MS));
		await seedCapacity(t, 2);
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const resumed = await getJob(t, data.campaignId);
		expect(resumed?.resumeAt).toBeUndefined();
		expect(resumed?.updatedAt).toBeLessThanOrEqual(Date.now());
	});

	it('resumes on the FOLLOWING day from the committed cursor, with the day counter reset', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 6);
		await seedCapacity(t, 2);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		vi.setSystemTime(new Date(Date.now() + DAY_MS));
		await seedCapacity(t, 2);
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		// Day two carried its own slice and nobody was sent twice.
		expect(await countSends(t, data.campaignId)).toBe(4);
		const job = await getJob(t, data.campaignId);
		expect(job?.planDayIndex).toBe(1);
		expect(job?.enqueuedToday).toBe(2);
		expect(job?.resumeAt).toBeUndefined();
		await t.run(async (ctx) => {
			const sends = await ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect();
			expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(4);
		});
	});

	it('handles a capacity change mid-plan: the plan re-shortens and the walk finishes', async () => {
		const t = convexTest(schema, modules);
		// Two on day one, 100 on day two, the rest on day three.
		const data = await setupWalker(t, 110);
		await seedCapacity(t, 2);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const longPlan = (await getJob(t, data.campaignId))?.planTotalDays ?? 0;
		expect(longPlan).toBe(3);

		// An IP joins the pool the next day: the remainder now fits in one day.
		vi.setSystemTime(new Date(Date.now() + DAY_MS));
		await seedCapacity(t, 500);
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('done');
		expect(job?.planTotalDays).toBe(2);
		expect(await countSends(t, data.campaignId)).toBe(110);
	});

	it('with NO warming state at all the walk is exactly the shipped single-day one', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 6);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('done');
		expect(await countSends(t, data.campaignId)).toBe(6);
	});

	async function setAbuseStatus(
		t: TestConvex<typeof schema>,
		to: 'clean' | 'warned' | 'suspended'
	) {
		await t.mutation(internal.workspaces.abuseStatus.adminOverride, {
			input: { to, at: Date.now(), reason: `set to ${to} by the test`, changedBy: 'test' },
		});
	}

	// A suspension lands between two days of a multi-day plan. The walk must
	// send nothing further while sending is not allowed, say so on the
	// campaign, and pick up where it stopped once the suspension is lifted.
	describe('a suspension after day one', () => {
		async function startDayOne(t: TestConvex<typeof schema>) {
			const data = await setupWalker(t, 6);
			await enableFeatures(t, ['campaigns']);
			await t.run(async (ctx) => {
				await ctx.db.insert('instanceSettings', createTestInstanceSettings());
			});
			await seedCapacity(t, 2);
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
			expect(await countSends(t, data.campaignId)).toBe(2);
			return data;
		}

		async function nextDayHop(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
			vi.setSystemTime(new Date(Date.now() + DAY_MS));
			await seedCapacity(t, 2);
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		}

		it('sends nothing further, shows the hold, and resumes after the lift with each recipient mailed once', async () => {
			const t = convexTest(schema, modules);
			const data = await startDayOne(t);
			await setAbuseStatus(t, 'suspended');

			await nextDayHop(t, data.campaignId);
			await nextDayHop(t, data.campaignId);
			expect(await countSends(t, data.campaignId)).toBe(2);

			const held = await getJob(t, data.campaignId);
			expect(held?.phase).toBe('resolving');
			expect(held?.holdStartedAt).toBeDefined();
			// The hold re-checks on its own schedule and stays out of the watchdog's
			// stale range, like a capacity park.
			expect(held?.resumeAt).toBeGreaterThan(Date.now());
			expect((await t.mutation(internal.campaigns.sendJob.redriveStuckSendJobs, {})).redriven).toBe(
				0
			);
			expect(
				await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId: data.campaignId })
			).toEqual({ kind: 'held', status: 'suspended', since: held?.holdStartedAt, holdDays: 4 });

			await setAbuseStatus(t, 'clean');
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
			expect(await countSends(t, data.campaignId)).toBe(4);
			await nextDayHop(t, data.campaignId);

			const job = await getJob(t, data.campaignId);
			expect(job?.phase).toBe('done');
			expect(job?.holdStartedAt).toBeUndefined();
			await t.run(async (ctx) => {
				const sends = await ctx.db
					.query('emailSends')
					.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
					.collect();
				expect(sends).toHaveLength(6);
				expect(new Set(sends.map((s) => String(s.contactId))).size).toBe(6);
			});
			expect(
				await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId: data.campaignId })
			).toBeNull();
		});

		it('a warned workspace holds nothing', async () => {
			const t = convexTest(schema, modules);
			const data = await startDayOne(t);
			await setAbuseStatus(t, 'warned');

			await nextDayHop(t, data.campaignId);
			expect(await countSends(t, data.campaignId)).toBe(4);
			expect((await getJob(t, data.campaignId))?.holdStartedAt).toBeUndefined();
		});

		it('a hold that outlasts the delivery deadline ends the walk instead of waiting forever', async () => {
			const t = convexTest(schema, modules);
			const data = await startDayOne(t);
			await setAbuseStatus(t, 'suspended');
			await nextDayHop(t, data.campaignId);
			const holdStartedAt = (await getJob(t, data.campaignId))?.holdStartedAt;
			expect(holdStartedAt).toBeDefined();

			vi.setSystemTime(new Date(holdStartedAt! + GOVERNED_MTA_MAX_MESSAGE_AGE_MS));
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });

			const job = await getJob(t, data.campaignId);
			expect(job?.phase).toBe('done');
			expect(job?.holdExpiredAt).toBe(Date.now());
			expect(await countSends(t, data.campaignId)).toBe(2);
			// Lifting the suspension afterwards does not restart a finished walk.
			await setAbuseStatus(t, 'clean');
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
			expect(await countSends(t, data.campaignId)).toBe(2);
			expect(
				await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId: data.campaignId })
			).toEqual({
				kind: 'stopped',
				cause: 'suspended',
				at: job?.holdExpiredAt,
				holdDays: 4,
			});
		});
	});

	// A campaign crosses its own complaint line between two days of its plan.
	describe('a campaign that draws too many complaints on day one', () => {
		/** Two of six mailed for real; the counters say it was `sent` of a larger campaign. */
		async function startDayOne(t: TestConvex<typeof schema>, sent: number) {
			const data = await setupWalker(t, 6);
			await enableFeatures(t, ['campaigns']);
			await seedCapacity(t, 2);
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
			await countSent(t, data.campaignId, sent);
			return data;
		}

		async function countSent(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>, n: number) {
			await t.run((ctx) => bumpCampaignStats(ctx, campaignId, { statsSent: n }));
		}

		/** `n` recipients of mail sent at `sentAt` report it; not part of the walk's audience. */
		async function complain(
			t: TestConvex<typeof schema>,
			campaignId: Id<'campaigns'>,
			n: number,
			sentAt = Date.now()
		) {
			for (let i = 0; i < n; i += 1) {
				const id = await t.run(async (ctx) => {
					const contactId = await ctx.db.insert('contacts', createTestContact());
					return await ctx.db.insert(
						'emailSends',
						createTestEmailSend({ campaignId, contactId, status: 'sent', sentAt })
					);
				});
				await t.mutation(internal.delivery.sendLifecycle.transition, {
					send: { kind: 'campaign', id },
					transition: { to: 'complained', at: Date.now() },
				});
			}
		}

		const sweep = (t: TestConvex<typeof schema>) =>
			t.mutation(internal.campaigns.lifecycle.reconcileSendingCampaigns, {});

		async function nextDayHop(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
			vi.setSystemTime(new Date(Date.now() + DAY_MS));
			await seedCapacity(t, 2);
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		}

		async function sendsOfAudience(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
			return await t.run(async (ctx) => {
				const sends = await ctx.db
					.query('emailSends')
					.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
					.collect();
				// `complain` adds its own rows, which are not the walk's.
				return sends
					.filter((send) => send.status !== 'complained')
					.map((send) => String(send.contactId));
			});
		}

		it('mails nobody further until a person resumes it, then each recipient once', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await startDayOne(t, 1000);
			await complain(t, campaignId, 5);
			await sweep(t);

			await nextDayHop(t, campaignId);
			expect(await sendsOfAudience(t, campaignId)).toHaveLength(2);
			expect((await getJob(t, campaignId))?.phase).toBe('resolving');
			expect(await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })).toEqual({
				kind: 'paused',
				reason: 'complaints',
				pausedAt: Date.now() - DAY_MS,
				sent: 1000,
				count: 5,
				holdDays: 4,
				unreached: { count: 0, isComplete: false },
			});

			await t.mutation(api.campaigns.sendPause.resume, { campaignId });
			// The same numbers do not pause it again.
			await sweep(t);
			expect(await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })).toBeNull();
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
			await nextDayHop(t, campaignId);

			const mailed = await sendsOfAudience(t, campaignId);
			expect(mailed).toHaveLength(6);
			expect(new Set(mailed).size).toBe(6);
			expect((await getJob(t, campaignId))?.phase).toBe('done');
		});

		it('after a resume only complaints about mail sent since pause it again', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await startDayOne(t, 1000);
			const dayOne = Date.now();
			await complain(t, campaignId, 5);
			await sweep(t);
			vi.setSystemTime(new Date(dayOne + 60_000));
			await t.mutation(api.campaigns.sendPause.resume, { campaignId });
			const pauseOf = async () => (await t.run((ctx) => ctx.db.get(campaignId)))?.sendPause;

			vi.setSystemTime(new Date(dayOne + 120_000));
			await countSent(t, campaignId, 200);
			await complain(t, campaignId, 8, dayOne);
			await sweep(t);
			expect(await pauseOf()).toBeUndefined();

			await complain(t, campaignId, 5);
			await sweep(t);
			expect(await pauseOf()).toMatchObject({ reason: 'complaints', sent: 200, count: 5 });
		});

		it('keeps an A/B test open until its whole test group is mailed', async () => {
			const t = convexTest(schema, modules);
			const data = await setupWalker(t, 6);
			const { campaignId } = data;
			await t.run((ctx) =>
				ctx.db.patch(campaignId, {
					isABTest: true,
					abTestStatus: 'testing',
					// Everyone is in the test group, so the winner phase mails nobody.
					abTestConfig: {
						testType: 'subject',
						splitPercentage: 50,
						winnerCriteria: 'open_rate',
						testDuration: 1,
						variantBSubject: 'B',
					},
				})
			);
			await enableFeatures(t, ['campaigns']);
			await seedCapacity(t, 2);
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
			await countSent(t, campaignId, 1000);
			await complain(t, campaignId, 5);
			await sweep(t);

			const pickWinner = () =>
				t.action(internal.campaigns.abTest.autoDeclareWinner, { campaignId });
			expect(await pickWinner()).toEqual({ skipped: true });
			await expect(
				t.mutation(api.campaigns.abTest.declareABTestWinner, { campaignId, winner: 'A' })
			).rejects.toThrow(/test group/);

			await t.mutation(api.campaigns.sendPause.resume, { campaignId });
			await nextDayHop(t, campaignId);
			await nextDayHop(t, campaignId);
			const mailed = await sendsOfAudience(t, campaignId);
			expect(mailed).toHaveLength(6);
			expect(new Set(mailed).size).toBe(6);
			expect(await pickWinner()).toMatchObject({ skipped: false });
		});

		it('ends without the rest when nobody resumes it, and says why', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await startDayOne(t, 1000);
			await complain(t, campaignId, 5);
			await sweep(t);
			await nextDayHop(t, campaignId);
			vi.setSystemTime(
				new Date((await getJob(t, campaignId))!.holdStartedAt! + GOVERNED_MTA_MAX_MESSAGE_AGE_MS)
			);
			await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });

			expect(await sendsOfAudience(t, campaignId)).toHaveLength(2);
			expect(
				await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })
			).toMatchObject({ kind: 'stopped', cause: 'paused' });
			await expect(t.mutation(api.campaigns.sendPause.resume, { campaignId })).rejects.toThrow(
				/ended/
			);
		});

		it('does not call a campaign paused when every mail is already with the mail server', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await startDayOne(t, 1000);
			await complain(t, campaignId, 5);
			await t.run(async (ctx) => {
				const job = await ctx.db.query('campaignSendJobs').first();
				await ctx.db.patch(job!._id, { phase: 'done' });
				const queued = await ctx.db
					.query('emailSends')
					.withIndex('by_campaign_and_status', (q) =>
						q.eq('campaignId', campaignId).eq('status', 'queued')
					)
					.collect();
				for (const send of queued) {
					await ctx.db.patch(send._id, { providerMessageId: `send_${send._id}` });
				}
			});
			await sweep(t);
			const campaign = await t.run((ctx) => ctx.db.get(campaignId));
			expect(campaign?.status).toBe('sending');
			expect(campaign?.sendPause).toBeUndefined();
		});
	});

	describe('a campaign a person pauses', () => {
		async function start(t: TestConvex<typeof schema>, capacity = 2) {
			const data = await setupWalker(t, 6);
			await enableFeatures(t, ['campaigns']);
			await seedCapacity(t, capacity);
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
			return data;
		}

		const hop = (t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) =>
			t.action(internal.campaigns.send.resolveCampaignPage, { campaignId });
		const pause = (t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) =>
			t.mutation(api.campaigns.sendPause.pause, { campaignId });
		const resume = (t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) =>
			t.mutation(api.campaigns.sendPause.resume, { campaignId });

		async function nextDay(t: TestConvex<typeof schema>) {
			vi.setSystemTime(new Date(Date.now() + DAY_MS));
			await seedCapacity(t, 2);
		}

		async function mailedAddresses(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
			return await t.run(async (ctx) =>
				(
					await ctx.db
						.query('emailSends')
						.withIndex('by_campaign', (q) => q.eq('campaignId', campaignId))
						.collect()
				)
					.map((send) => send.contactEmail)
					.sort()
			);
		}

		/** Run the count's steps, which the held fake timers never fire. */
		async function finishCount(t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) {
			const startedAt = (await getJob(t, campaignId))!.unreached!.startedAt;
			await t.mutation(internal.campaigns.unreachedCount.countPage, { campaignId, startedAt });
			return (await getJob(t, campaignId))?.unreached;
		}

		/** The mail server takes every mail written so far. */
		const handOverQueuedMail = (t: TestConvex<typeof schema>) =>
			t.run(async (ctx) => {
				for (const send of await ctx.db.query('emailSends').collect()) {
					await ctx.db.patch(send._id, { providerMessageId: `send_${send._id}` });
				}
			});

		const auditActions = (t: TestConvex<typeof schema>) =>
			t.run(async (ctx) =>
				(await ctx.db.query('auditLogs').collect())
					.filter((row) => row.action.startsWith('campaign.send_'))
					.map((row) => [row.action, row.userId])
			);

		it('mails nobody further, then mails each waiting recipient once at the daily pace', async () => {
			const t = convexTest(schema, modules);
			const { campaignId, contactIds } = await start(t);
			await t.run((ctx) =>
				ctx.db.insert('userProfiles', {
					authUserId: 'test-user',
					email: 'owner@example.com',
					createdAt: Date.now(),
					updatedAt: Date.now(),
				})
			);
			await hop(t, campaignId);
			expect(await pause(t, campaignId)).toEqual({ isPaused: true });
			// Clicked twice, or by two people.
			expect(await pause(t, campaignId)).toEqual({ isPaused: true });

			await nextDay(t);
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(2);
			expect(await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })).toEqual({
				kind: 'paused',
				reason: 'manual',
				pausedAt: Date.now() - DAY_MS,
				sent: 0,
				count: 0,
				holdDays: 4,
				// The profile has no name.
				pausedByName: 'owner@example.com',
				unreached: { count: 0, isComplete: false },
			});
			expect(await finishCount(t, campaignId)).toMatchObject({ count: 4, isComplete: true });

			// Three of the four waiting stop being eligible while it is paused.
			const waiting = await t.run(async (ctx) => {
				const mailed = new Set(
					(await ctx.db.query('emailSends').collect()).map((send) => String(send.contactId))
				);
				return contactIds.filter((id) => !mailed.has(String(id)));
			});
			await t.run(async (ctx) => {
				await ctx.db.patch(waiting[0]!, { unsubscribedAt: Date.now() });
				const blocked = (await ctx.db.get(waiting[1]!))!.email!;
				await ctx.db.insert('blockedEmails', createTestBlockedEmail({ email: blocked }));
				const membership = await ctx.db
					.query('contactTopics')
					.withIndex('by_contact', (q) => q.eq('contactId', waiting[2]!))
					.first();
				await ctx.db.delete(membership!._id);
			});

			await resume(t, campaignId);
			expect((await getJob(t, campaignId))?.unreached).toBeUndefined();
			for (let i = 0; i < 3; i += 1) {
				await hop(t, campaignId);
				await hop(t, campaignId);
				await nextDay(t);
			}
			const mailed = await mailedAddresses(t, campaignId);
			expect(mailed).toHaveLength(3);
			expect(new Set(mailed).size).toBe(3);
			expect((await getJob(t, campaignId))?.phase).toBe('done');
			expect(await auditActions(t)).toEqual([
				['campaign.send_paused', 'test-user'],
				['campaign.send_resumed', 'test-user'],
			]);
		});

		it('goes on with one day of its plan after the resume, not with everything left', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await start(t);
			await hop(t, campaignId);
			await pause(t, campaignId);
			await nextDay(t);
			await hop(t, campaignId);
			await nextDay(t);

			await resume(t, campaignId);
			await hop(t, campaignId);
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(4);
			expect((await getJob(t, campaignId))?.resumeAt).toBeGreaterThan(Date.now());
		});

		it('keeps back the page of a hop it overtakes, and that page goes out after the resume', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await start(t, 100);
			const job = (await getJob(t, campaignId))!;
			await pause(t, campaignId);
			// The hop read its page before the pause and commits it after.
			const committed = await t.mutation(internal.campaigns.walkerCommit.commitCampaignPage, {
				campaignId,
				read: { startedAt: job.startedAt, cursor: job.cursor, enqueuedCount: 0 },
				buckets: [],
				page: { nextCursor: null, pageCandidates: 6 },
				planDay: {
					planDayKey: '2026-01-01',
					enqueuedToday: 0,
					planDayIndex: 0,
					planTotalDays: 1,
					isPlanTruncated: false,
				},
			});
			expect(committed.kind).toBe('stale');
			expect(await getJob(t, campaignId)).toMatchObject({ phase: 'resolving', cursor: '' });

			await hop(t, campaignId);
			await resume(t, campaignId);
			await hop(t, campaignId);
			expect(new Set(await mailedAddresses(t, campaignId)).size).toBe(6);
		});

		it('has nothing to pause once the mail server has every mail', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await start(t, 100);
			await hop(t, campaignId);
			await handOverQueuedMail(t);
			expect(await t.query(api.campaigns.sendPause.getUnsentMail, { campaignId })).toMatchObject({
				atMailServer: 6,
				queued: 0,
			});
			expect(await pause(t, campaignId)).toEqual({ isPaused: false });
			await t.run((ctx) => ctx.db.patch(campaignId, { status: 'sent' }));
			expect(await pause(t, campaignId)).toEqual({ isPaused: false });
			expect((await t.run((ctx) => ctx.db.get(campaignId)))?.sendPause).toBeUndefined();
			expect(await auditActions(t)).toEqual([]);
		});

		it('has nothing to pause once a suspension has ended the send', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await start(t);
			await t.run((ctx) => ctx.db.insert('instanceSettings', createTestInstanceSettings()));
			await hop(t, campaignId);
			await setAbuseStatus(t, 'suspended');
			await nextDay(t);
			await hop(t, campaignId);
			// A mail of day one that the worker held back as well.
			await t.run(async (ctx) => {
				await ctx.db.patch((await ctx.db.query('emailSends').first())!._id, { status: 'queued' });
			});
			vi.setSystemTime(
				new Date((await getJob(t, campaignId))!.holdStartedAt! + GOVERNED_MTA_MAX_MESSAGE_AGE_MS)
			);
			await hop(t, campaignId);
			expect(await pause(t, campaignId)).toEqual({ isPaused: false });
			expect(
				await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })
			).toMatchObject({ kind: 'stopped', cause: 'suspended' });
		});

		it('leaves the hold of a suspension as it is when a person resumes during it', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await start(t);
			await t.run((ctx) => ctx.db.insert('instanceSettings', createTestInstanceSettings()));
			await hop(t, campaignId);
			await pause(t, campaignId);
			await setAbuseStatus(t, 'suspended');
			await nextDay(t);
			await hop(t, campaignId);
			const held = (await getJob(t, campaignId))!;
			expect(held.holdStartedAt).toBeDefined();
			vi.setSystemTime(new Date(Date.now() + 60_000));

			expect(await resume(t, campaignId)).toEqual({ isResumed: true });
			expect(await getJob(t, campaignId)).toMatchObject({
				holdStartedAt: held.holdStartedAt,
				resumeAt: held.resumeAt,
			});
			await setAbuseStatus(t, 'clean');
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(4);
		});

		it('holds a send that was still being prepared', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await setupWalker(t, 6);
			await enableFeatures(t, ['campaigns']);
			expect(await pause(t, campaignId)).toEqual({ isPaused: true });
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(0);
			expect(await finishCount(t, campaignId)).toMatchObject({ count: 6, isComplete: true });
			await resume(t, campaignId);
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(6);
		});

		it('becomes its own pause when complaints cross the line meanwhile', async () => {
			const t = convexTest(schema, modules);
			const { campaignId } = await start(t);
			await hop(t, campaignId);
			await pause(t, campaignId);
			await t.run((ctx) =>
				bumpCampaignStats(ctx, campaignId, { statsSent: 1000, statsComplained: 5 })
			);
			const pauseOf = async () => (await t.run((ctx) => ctx.db.get(campaignId)))?.sendPause;

			// Resumed before the sweep saw them: nobody has seen the complaints yet.
			await resume(t, campaignId);
			expect((await t.run((ctx) => ctx.db.get(campaignId)))?.sendResume).toBeUndefined();
			await pause(t, campaignId);
			await t.mutation(internal.campaigns.lifecycle.reconcileSendingCampaigns, {});
			expect(await pauseOf()).toEqual({
				reason: 'complaints',
				pausedAt: Date.now(),
				sent: 1000,
				count: 5,
			});
			// A click on the page that still shows the person's own pause.
			expect(
				await t.mutation(api.campaigns.sendPause.resume, {
					campaignId,
					pausedAt: Date.now() - 1,
				})
			).toEqual({ isResumed: false });
			expect(await pauseOf()).toMatchObject({ reason: 'complaints' });
			expect(
				await t.mutation(api.campaigns.sendPause.resume, { campaignId, pausedAt: Date.now() })
			).toEqual({ isResumed: true });
			await t.mutation(internal.campaigns.lifecycle.reconcileSendingCampaigns, {});
			expect(await pauseOf()).toBeUndefined();
		});

		/** An A/B test whose test group is written and whose rest waits for a winner. */
		async function startABTest(t: TestConvex<typeof schema>) {
			const { campaignId, contactIds } = await setupWalker(t, 6);
			await t.run((ctx) =>
				ctx.db.patch(campaignId, {
					isABTest: true,
					abTestStatus: 'testing',
					abTestConfig: {
						testType: 'subject',
						splitPercentage: 20,
						winnerCriteria: 'open_rate',
						testDuration: 1,
						variantBSubject: 'B',
					},
				})
			);
			await enableFeatures(t, ['campaigns']);
			await t.action(internal.campaigns.send.startCampaignSend, { campaignId });
			await hop(t, campaignId);
			const testGroup = await countSends(t, campaignId);
			expect(testGroup).toBeLessThan(contactIds.length);
			return { campaignId, contactIds, testGroup };
		}

		it('pauses between picking an A/B winner and the start of its walk', async () => {
			const t = convexTest(schema, modules);
			const { campaignId, contactIds, testGroup } = await startABTest(t);
			await handOverQueuedMail(t);
			await t.action(internal.campaigns.abTest.autoDeclareWinner, { campaignId });
			expect(await pause(t, campaignId)).toEqual({ isPaused: true });
			await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, { campaignId });
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(testGroup);
			// Someone of the test group whom the test did not mail gets no winner either.
			await t.run(async (ctx) => {
				await ctx.db.delete((await ctx.db.query('emailSends').first())!._id);
			});
			expect(await finishCount(t, campaignId)).toMatchObject({
				count: contactIds.length - testGroup,
				isComplete: true,
			});
			await resume(t, campaignId);
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(contactIds.length - 1);
		});

		it('keeps the rest of an A/B audience waiting when the winner is picked during the pause', async () => {
			const t = convexTest(schema, modules);
			const { campaignId, contactIds, testGroup } = await startABTest(t);

			await pause(t, campaignId);
			expect(await finishCount(t, campaignId)).toMatchObject({
				count: contactIds.length - testGroup,
				isComplete: true,
			});
			// Test mail the pause holds in the queue has no answers to judge yet.
			const pickWinner = () =>
				t.action(internal.campaigns.abTest.autoDeclareWinner, { campaignId });
			expect(await pickWinner()).toEqual({ skipped: true });
			await handOverQueuedMail(t);
			expect(await pickWinner()).toMatchObject({ skipped: false });
			await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, { campaignId });
			await hop(t, campaignId);
			expect(await countSends(t, campaignId)).toBe(testGroup);
			// The winner's walk is a new one, so whom it still has to reach is counted again.
			expect(await finishCount(t, campaignId)).toMatchObject({
				count: contactIds.length - testGroup,
			});

			await resume(t, campaignId);
			await hop(t, campaignId);
			expect(new Set(await mailedAddresses(t, campaignId)).size).toBe(contactIds.length);
			expect(await countSends(t, campaignId)).toBe(contactIds.length);
		});

		describe('and whose rest a person cancels', () => {
			const cancelRest = (t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) =>
				t.mutation(api.campaigns.sendCancel.cancelRest, { campaignId });
			const withdrawQueue = (t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) =>
				t.mutation(internal.campaigns.cancelledSends.withdrawQueuedSends, { campaignId });
			const campaignOf = (t: TestConvex<typeof schema>, campaignId: Id<'campaigns'>) =>
				t.run(async (ctx) => (await ctx.db.get(campaignId))!);
			const statuses = (t: TestConvex<typeof schema>) =>
				t.run(async (ctx) =>
					(await ctx.db.query('emailSends').collect()).map((send) => send.status).sort()
				);

			it('mails nobody further, and ends as sent to some of its audience', async () => {
				const t = convexTest(schema, modules);
				const { campaignId } = await start(t);
				await hop(t, campaignId);
				await nextDay(t);
				await hop(t, campaignId);
				// Two are out, two are queued, two have no send yet.
				await t.run((ctx) => bumpCampaignStats(ctx, campaignId, { statsSent: 2 }));
				expect(await cancelRest(t, campaignId)).toEqual({ isCancelled: false });
				await pause(t, campaignId);
				await finishCount(t, campaignId);
				expect((await finishCount(t, campaignId))?.queued).toMatchObject({
					count: 2,
					isComplete: true,
				});

				expect(await cancelRest(t, campaignId)).toEqual({ isCancelled: true });
				// Clicked twice, or by two people.
				expect(await cancelRest(t, campaignId)).toEqual({ isCancelled: true });
				const report = () => t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId });
				const cancelled = {
					kind: 'cancelled',
					cancelledAt: Date.now(),
					cancelledByName: null,
					sent: 2,
					audienceSize: 6,
					atMailServer: 0,
					isAtMailServerFloor: false,
					notSent: { count: 4, isComplete: true },
				};
				expect(await report()).toEqual(cancelled);

				await withdrawQueue(t, campaignId);
				await hop(t, campaignId);
				expect(await statuses(t)).toEqual(['cancelled', 'cancelled', 'sent', 'sent']);
				// The row carries the final count at once: the API reads it from there.
				expect(await campaignOf(t, campaignId)).toMatchObject({
					status: 'sent',
					statsCancelled: 2,
				});
				expect(await report()).toEqual(cancelled);

				// Nobody failed, and the report counts only who was mailed.
				expect(await t.query(api.delivery.sends.getStatsByCampaign, { campaignId })).toMatchObject({
					total: 2,
					failed: 0,
					bounced: 0,
				});
				expect(
					(await t.query(api.delivery.sendFailures.getFailureSummary, { campaignId })).failed.total
				).toBe(0);
				await expect(resume(t, campaignId)).rejects.toThrow(/paused/);
				expect(await pause(t, campaignId)).toEqual({ isPaused: false });
				expect(await auditActions(t)).toEqual([
					['campaign.send_paused', 'test-user'],
					['campaign.send_cancelled', 'test-user'],
				]);
			});

			it('withdraws a long queue in batches', async () => {
				const t = convexTest(schema, modules);
				const { campaignId, contactIds } = await start(t);
				await pause(t, campaignId);
				await t.run(async (ctx) => {
					for (let i = 0; i < 250; i += 1) {
						const send = { campaignId, contactId: contactIds[0]!, status: 'queued' as const };
						await ctx.db.insert('emailSends', {
							...createTestEmailSend(send),
							providerMessageId: undefined,
						});
					}
				});
				const queuedCount = async () =>
					(await statuses(t)).filter((status) => status === 'queued').length;
				// A relay may have the first 210, so the first step finds nothing it may withdraw.
				await t.run(async (ctx) => {
					for (const send of (await ctx.db.query('emailSends').collect()).slice(0, 210)) {
						await ctx.db.patch(send._id, { firstAttemptAt: Date.now() });
					}
				});
				await cancelRest(t, campaignId);
				await withdrawQueue(t, campaignId);
				expect(await queuedCount()).toBe(250);

				const next = await t.run(async (ctx) =>
					(await ctx.db.system.query('_scheduled_functions').collect())
						.filter((job) => job.name.includes('withdrawQueuedSends'))
						.map((job) => job.args[0] as { campaignId: Id<'campaigns'>; cursor?: string })
						.find((args) => args.cursor !== undefined)
				);
				await t.mutation(internal.campaigns.cancelledSends.withdrawQueuedSends, next!);
				expect(await queuedCount()).toBe(210);
				expect((await campaignOf(t, campaignId)).status).toBe('sending');
			});

			it('has nobody to cancel once the mail server has every mail, or the pause ran out', async () => {
				const t = convexTest(schema, modules);
				const { campaignId } = await start(t, 100);
				await hop(t, campaignId);
				await pause(t, campaignId);
				await handOverQueuedMail(t);
				expect(await cancelRest(t, campaignId)).toEqual({ isCancelled: false });

				const other = convexTest(schema, modules);
				const expired = await start(other);
				await pause(other, expired.campaignId);
				const job = (await getJob(other, expired.campaignId))!;
				await other.run((ctx) =>
					ctx.db.patch(job._id, { phase: 'done', holdExpiredAt: Date.now() })
				);
				expect(await cancelRest(other, expired.campaignId)).toEqual({ isCancelled: false });
				expect((await campaignOf(other, expired.campaignId)).sendCancel).toBeUndefined();
			});

			it('leaves mail that a mail server or a relay may have to its own end', async () => {
				const t = convexTest(schema, modules);
				const { campaignId } = await start(t, 100);
				await hop(t, campaignId);
				const [atServer, attempted] = await t.run(async (ctx) => {
					const sends = await ctx.db.query('emailSends').collect();
					await ctx.db.patch(sends[0]!._id, { providerMessageId: 'accepted' });
					await ctx.db.patch(sends[1]!._id, { firstAttemptAt: Date.now() });
					return sends.map((send) => send._id);
				});
				await pause(t, campaignId);
				await cancelRest(t, campaignId);
				await finishCount(t, campaignId);
				const notSent = async () =>
					(await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })) as unknown;
				// The tried one may still arrive, so nobody can say yet that it did not.
				const counted = { atMailServer: 1, notSent: { count: 4, isComplete: false } };
				expect(await notSent()).toMatchObject(counted);
				expect(await notSent()).not.toHaveProperty('audienceSize');
				await withdrawQueue(t, campaignId);
				expect((await campaignOf(t, campaignId)).status).toBe('sending');
				expect(await notSent()).toMatchObject(counted);
				const settle = (id: Id<'emailSends'>) =>
					t.mutation(internal.delivery.sendLifecycle.transition, {
						send: { kind: 'campaign', id },
						transition: { to: 'sent', at: Date.now(), providerMessageId: `m_${id}` },
					});
				await settle(atServer!);
				await settle(attempted!);
				expect((await campaignOf(t, campaignId)).status).toBe('sent');
				expect(await statuses(t)).toEqual([...Array(4).fill('cancelled'), 'sent', 'sent']);
				expect(await notSent()).toMatchObject({
					atMailServer: 0,
					notSent: { count: 4, isComplete: true },
				});
			});

			it('sends no winner of an A/B test, and still counts whom the test never reached', async () => {
				const t = convexTest(schema, modules);
				const { campaignId, contactIds, testGroup } = await startABTest(t);
				await pause(t, campaignId);
				await cancelRest(t, campaignId);
				await withdrawQueue(t, campaignId);
				expect((await campaignOf(t, campaignId)).status).toBe('sent');
				// The count was still running when the campaign ended.
				await finishCount(t, campaignId);
				expect(
					await t.query(api.campaigns.sendHold.getCampaignSendHold, { campaignId })
				).toMatchObject({ sent: 0, notSent: { count: contactIds.length, isComplete: true } });

				expect(await t.action(internal.campaigns.abTest.autoDeclareWinner, { campaignId })).toEqual(
					{
						skipped: true,
					}
				);
				await expect(
					t.mutation(api.campaigns.abTest.declareABTestWinner, { campaignId, winner: 'A' })
				).rejects.toThrow(/cancelled/);
				await t.run((ctx) => ctx.db.patch(campaignId, { abWinner: 'A' }));
				await t.action(internal.campaigns.send.sendCampaignWinnerToRemainder, { campaignId });
				await hop(t, campaignId);
				expect(await countSends(t, campaignId)).toBe(testGroup);
			});

			it('is refused while the send is still being prepared', async () => {
				const t = convexTest(schema, modules);
				const { campaignId } = await setupWalker(t, 6);
				await enableFeatures(t, ['campaigns']);
				await pause(t, campaignId);
				await expect(cancelRest(t, campaignId)).rejects.toThrow(/prepared/);
			});
		});
	});
});

// ─── One hop's stop conditions and per-hop content ─────────────────────────
// What a hop writes when it must not walk, and the content and counters a
// walking hop derives from the campaign, pinned before the hop's decisions
// moved into `campaigns/pageDecision.ts`.
describe('Campaign send walker — stop conditions and per-hop content', () => {
	it('stops without writing when the campaign left sending between hops', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 5);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.run(async (ctx) => ctx.db.patch(data.campaignId, { status: 'draft' }));

		const result = await t.action(internal.campaigns.send.resolveCampaignPage, {
			campaignId: data.campaignId,
		});
		expect(result).toEqual({ done: true, pageEnqueued: 0 });
		expect(await countSends(t, data.campaignId)).toBe(0);
		const job = await getJob(t, data.campaignId);
		expect(job?.phase).toBe('resolving');
		expect(job?.cursor).toBe('');
		expect(job?.enqueuedCount).toBe(0);
	});

	it('stops without writing when the walk is already done', async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 5);
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.action(internal.campaigns.send.resolveCampaignPage, { campaignId: data.campaignId });
		const before = await getJob(t, data.campaignId);
		expect(before?.phase).toBe('done');

		const result = await t.action(internal.campaigns.send.resolveCampaignPage, {
			campaignId: data.campaignId,
		});
		expect(result).toEqual({ done: true, pageEnqueued: 0 });
		expect(await countSends(t, data.campaignId)).toBe(5);
		expect((await getJob(t, data.campaignId))?.updatedAt).toBe(before?.updatedAt);
	});

	it("uses the campaign's subject over the template's and bumps the daily count by the page", async () => {
		const t = convexTest(schema, modules);
		const data = await setupWalker(t, 3);
		await t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', { createdAt: Date.now() });
		});
		await t.action(internal.campaigns.send.startCampaignSend, { campaignId: data.campaignId });
		await t.run(async (ctx) =>
			ctx.db.patch(data.campaignId, { subject: 'Campaign subject {{firstName}}' })
		);

		const result = await t.action(internal.campaigns.send.resolveCampaignPage, {
			campaignId: data.campaignId,
		});
		expect(result).toEqual({ done: true, pageEnqueued: 3 });
		const sends = await t.run(async (ctx) =>
			ctx.db
				.query('emailSends')
				.withIndex('by_campaign', (q) => q.eq('campaignId', data.campaignId))
				.collect()
		);
		expect(sends.map((send) => send.personalizedSubject).sort()).toEqual([
			'Campaign subject First0',
			'Campaign subject First1',
			'Campaign subject First2',
		]);
		const daily = await t.run(async (ctx) => readInstanceCounter(ctx.db, 'sends'));
		expect(daily.dailySendCount).toBe(3);
	});
});
