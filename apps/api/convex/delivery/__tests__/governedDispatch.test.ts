import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as SendProviderCatalog from '../../lib/sendProviders/catalog';
import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { getFunctionName } from 'convex/server';
import { internal } from '../../_generated/api';
import type { ActionCtx } from '../../_generated/server';
import type {
	AcceptanceSemantics,
	MessageIdSource,
	SendProviderKind,
} from '../../lib/sendProviders/catalog';

const resolveLastMileRouting = vi.hoisted(() => vi.fn());
const sendProviderDispatch = vi.hoisted(() => vi.fn());
/**
 * The declaration the catalog accessors report, steerable per test so one send
 * can be replayed under semantics that deliberately disagree with its kind —
 * the only way to prove the boundary reads the catalog rather than the kind
 * name. `null` is pass-through: every test that does not call
 * `declare()` sees the real catalog, and every test resets it afterwards.
 */
const declared = vi.hoisted(() => ({
	current: null as null | {
		acceptanceSemantics: AcceptanceSemantics;
		messageIdSource: MessageIdSource;
	},
}));

vi.mock('../lastMileRouting', () => ({ resolveLastMileRouting }));
vi.mock('../../lib/sendProviders/dispatch', () => ({ sendProviderDispatch }));
vi.mock('../../lib/sendProviders/catalog', async (importOriginal) => {
	const actual = await importOriginal<typeof SendProviderCatalog>();
	return {
		...actual,
		acceptanceSemanticsFor: (kind: SendProviderKind) =>
			declared.current?.acceptanceSemantics ?? actual.acceptanceSemanticsFor(kind),
		messageIdSourceFor: (kind: SendProviderKind) =>
			declared.current?.messageIdSource ?? actual.messageIdSourceFor(kind),
		// NOTHING ELSE IS REPLACED. `preassignsProviderMessageId` and
		// `takesCustodyOnAcceptance` take the DECLARATION rather than the kind, so
		// steering the two lookups above is enough and the real derivations run in
		// both modes — a copy of them here would keep passing after production's
		// rule tightened, which is precisely the regression this file exists to
		// catch.
	};
});

import { dispatchGovernedEmail } from '../governedDispatch';
import { planCompletionOutcome } from '../sendCompletionDecision';
import type { WorkerEnvelopeInput, WorkerRetryState } from '../workerEnvelope';
import type { Id } from '../../_generated/dataModel';

const runMutation = vi.fn().mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() });
const ctx = { runMutation } as unknown as ActionCtx;
// A REAL envelope, not a stub. The deferral and replay arms now carry it
// through a Convex validator (the worker action's `returns`, and the shape the
// completion callback matches against), so a partial fixture would prove a
// round trip the wire would refuse.
const envelopeInput: WorkerEnvelopeInput = {
	kind: 'campaign',
	to: 'recipient@example.com',
	from: 'sender@example.com',
	template: { subject: 'Subject', htmlContent: '<p>Body</p>' },
	contactInfo: { email: 'recipient@example.com' },
	emailSendId: 'send-row-1' as Id<'emailSends'>,
	organizationId: 'org-1',
};
const baseRequest = {
	envelopeInput,
	deliveryDomain: 'production' as const,
	messageType: 'campaign' as const,
	to: 'recipient@example.com',
	from: 'sender@example.com',
	organizationId: 'org-1',
	sendRef: { kind: 'campaign' as const, id: 'send-row-1' as never },
	message: {
		subject: 'Subject',
		html: '<p>Body</p>',
		text: 'Body',
	},
};

/** The identity-binding mutation, by REFERENCE — not by argument shape. */
const BIND_PROVIDER_IDENTITY = getFunctionName(
	internal.delivery.sendLifecycle.bindMtaProviderIdentity
);

/**
 * FILE-SCOPE, so a steered declaration can never outlive the test that set it:
 * every assertion outside `describe('reads the declared dispatch semantics, not
 * the kind')` reads the real catalog, whatever order tests are added in.
 */
afterEach(() => {
	declared.current = null;
});

describe('dispatchGovernedEmail', () => {
	afterEach(() => vi.useRealTimers());

	beforeEach(() => {
		resolveLastMileRouting.mockReset();
		sendProviderDispatch.mockReset();
		runMutation.mockClear();
	});

	it('returns a typed retry envelope without dispatching when routing defers', async () => {
		resolveLastMileRouting.mockResolvedValue({
			kind: 'defer',
			retryAfterMs: 30_000,
			origin: 'governed',
		});

		const result = await dispatchGovernedEmail(ctx, baseRequest);

		expect(resolveLastMileRouting).toHaveBeenCalledWith(ctx, {
			messageType: 'campaign',
			to: 'recipient@example.com',
			from: 'sender@example.com',
			providerType: undefined,
			ipPool: undefined,
			organizationId: 'org-1',
			idempotencyKey: 'send_send-row-1',
			workAttemptId: expect.any(String),
			routingReentryToken: 'reentry-token',
			startedAt: expect.any(Number),
			deliveryDomain: 'production',
			mtaReconciliation: false,
			// The durable Send id travels with the routing request so an
			// adaptive_mix cell dispatches on the arm the enqueue transaction
			// recorded for this recipient.
			sendId: 'send-row-1',
			// A campaign send has no stored correlation id; the attempt mints one.
			correlationId: expect.stringMatching(/^dsp_[0-9a-f]{32}$/),
		});
		expect(sendProviderDispatch).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			kind: 'deferred',
			retryAfterMs: 30_000,
			envelopeInput,
			retryState: { attempt: 2, idempotencyKey: 'send_send-row-1' },
		});
	});

	it('binds the governed MTA route, lease, pool, and stable idempotency key', async () => {
		runMutation
			.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true });
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mta',
			route: { ipPool: 'campaign' },
			organizationId: 'org-1',
			routingLease: 'lease-1',
		});
		sendProviderDispatch.mockResolvedValue({
			result: { success: true, id: 'mta-dedup-sentinel' },
			providerType: 'mta',
			latencyMs: 12,
			attempts: 1,
		});

		const result = await dispatchGovernedEmail(ctx, baseRequest);

		expect(sendProviderDispatch).toHaveBeenCalledWith(
			ctx,
			'mta',
			{
				to: 'recipient@example.com',
				from: 'sender@example.com',
				replyTo: undefined,
				...baseRequest.message,
			},
			{
				messageId: 'send_send-row-1',
				workAttemptId: expect.any(String),
				routingReentryToken: 'reentry-token',
				organizationId: 'org-1',
				messageType: 'campaign',
				deliveryDomain: 'production',
				routingLease: 'lease-1',
				allowWarmupOverflow: false,
				ipPool: 'campaign',
				correlationId: expect.stringMatching(/^dsp_[0-9a-f]{32}$/),
				routingReentry: {
					envelopeInput,
					retryState: {
						attempt: 2,
						startedAt: expect.any(Number),
						idempotencyKey: 'send_send-row-1',
					},
				},
			}
		);
		expect(result).toEqual({
			kind: 'accepted',
			providerMessageId: 'send_send-row-1',
			providerType: 'mta',
			sendLatencyMs: 12,
			isCustodyHandoff: true,
		});
	});

	// G-02 — the envelope's engagement score is stamped onto MtaExtras. The
	// exact-match assertion above is the companion regression: with NO score on
	// the request the extras object is byte-for-byte what it always was.
	describe('the mailto unsubscribe target', () => {
		function routeTo(providerKind: 'mta' | 'smtp') {
			runMutation.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() });
			// Only the MTA binds its provider identity before the send.
			if (providerKind === 'mta') runMutation.mockResolvedValueOnce({ ok: true });
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind,
				route: providerKind === 'mta' ? { ipPool: 'campaign' } : null,
				organizationId: 'org-1',
				...(providerKind === 'mta' ? { routingLease: 'lease-1' } : {}),
			});
			sendProviderDispatch.mockResolvedValue({
				result: { success: true, id: 'message-1' },
				providerType: providerKind,
				latencyMs: 4,
				attempts: 1,
			});
		}

		it('is asked of the MTA for a marketing message it carries', async () => {
			routeTo('mta');
			await dispatchGovernedEmail(ctx, { ...baseRequest, listUnsubscribeMailto: true });
			expect(sendProviderDispatch.mock.calls[0]?.[3]).toMatchObject({
				listUnsubscribeMailto: true,
			});
		});

		it('is not asked of a relay, whose return path does not reach Owlat', async () => {
			routeTo('smtp');
			await dispatchGovernedEmail(ctx, { ...baseRequest, listUnsubscribeMailto: true });
			expect(sendProviderDispatch.mock.calls[0]?.[3]).toEqual({});
		});

		it('is not asked for when the worker did not request it', async () => {
			routeTo('mta');
			await dispatchGovernedEmail(ctx, baseRequest);
			expect(sendProviderDispatch.mock.calls[0]?.[3]).not.toHaveProperty('listUnsubscribeMailto');
		});
	});

	describe('engagementScore on MtaExtras', () => {
		async function extrasForScore(engagementScore: number | undefined) {
			runMutation
				.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() })
				.mockResolvedValueOnce({ ok: true });
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'mta',
				route: { ipPool: 'campaign' },
				organizationId: 'org-1',
				routingLease: 'lease-1',
			});
			sendProviderDispatch.mockResolvedValue({
				result: { success: true, id: 'mta-1' },
				providerType: 'mta',
				latencyMs: 4,
				attempts: 1,
			});

			await dispatchGovernedEmail(ctx, { ...baseRequest, engagementScore });

			return sendProviderDispatch.mock.calls[0]?.[3] as Record<string, unknown>;
		}

		it('stamps a scored recipient onto the extras', async () => {
			expect((await extrasForScore(87))['engagementScore']).toBe(87);
		});

		it('keeps a 0 ("cold") score — it is a real band, not an absence', async () => {
			const extras = await extrasForScore(0);
			expect(extras['engagementScore']).toBe(0);
			expect('engagementScore' in extras).toBe(true);
		});

		it('OMITS the key for an unscored recipient (not 0, not null)', async () => {
			const extras = await extrasForScore(undefined);
			expect('engagementScore' in extras).toBe(false);
			// Every shipped extra survives untouched.
			expect(extras).toMatchObject({
				messageId: 'send_send-row-1',
				workAttemptId: expect.any(String),
				routingReentryToken: 'reentry-token',
				organizationId: 'org-1',
				messageType: 'campaign',
				deliveryDomain: 'production',
				routingLease: 'lease-1',
				allowWarmupOverflow: false,
				ipPool: 'campaign',
			});
		});

		it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 101])(
			'treats the hostile score %p as unknown rather than clamping it',
			async (score) => {
				expect('engagementScore' in (await extrasForScore(score))).toBe(false);
			}
		);
	});

	it('preserves the original retry key when the provider rejects a stale lease', async () => {
		runMutation
			.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true });
		const startedAt = Date.now() - 100;
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mta',
			route: null,
			organizationId: 'org-1',
			routingLease: 'lease-2',
		});
		sendProviderDispatch.mockResolvedValue({
			result: {
				success: false,
				errorCode: 'ROUTING_DEFERRED',
				errorMessage: 'lease changed',
				retryAfterMs: 5_000,
			},
			providerType: 'mta',
			latencyMs: 3,
			attempts: 1,
		});

		const result = await dispatchGovernedEmail(ctx, {
			...baseRequest,
			retryState: {
				attempt: 2,
				startedAt,
				idempotencyKey: 'send_original',
			},
		});

		expect(result).toMatchObject({
			kind: 'deferred',
			retryAfterMs: 5_000,
			// The MTA withdrew its own lease at enqueue: governance about this
			// identity, so gate 2 may count it.
			deferralOrigin: 'governed',
			retryState: {
				attempt: 3,
				startedAt,
				idempotencyKey: 'send_original',
			},
		});
	});

	// Same 409 status, same wait, same bounded re-entry — and the
	// opposite claim: the MTA could not read back a lease record it wrote, so no
	// receiver refused anything and nothing was decided about this identity.
	// Marking it `governed` would let a lease-store outage spend gate 2's 10% ceiling
	// and walk a cell towards its 25% halt.
	// Files the MTA cannot take yet are the same claim about ourselves, and that
	// wait spends no attempt: only the delivery deadline ends it.
	it.each([
		['ROUTING_LEASE_UNREADABLE', 3],
		['FILES_NOT_ACCEPTED_YET', 2],
	])('defers a %s answer as our own fault, not the identity’s', async (errorCode, attempt) => {
		runMutation
			.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true });
		const startedAt = Date.now() - 100;
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mta',
			route: null,
			organizationId: 'org-1',
			routingLease: 'lease-3',
		});
		sendProviderDispatch.mockResolvedValue({
			result: {
				success: false,
				errorCode,
				errorMessage: 'Routing lease could not be read; resolve again',
				retryAfterMs: 5_000,
			},
			providerType: 'mta',
			latencyMs: 3,
			attempts: 1,
		});

		expect(
			await dispatchGovernedEmail(ctx, {
				...baseRequest,
				retryState: { attempt: 2, startedAt, idempotencyKey: 'send_original' },
			})
		).toMatchObject({
			kind: 'deferred',
			retryAfterMs: 5_000,
			deferralOrigin: 'local',
			retryState: { attempt, startedAt, idempotencyKey: 'send_original' },
		});
	});

	it('replays a request-never-arrived ambiguity with the same MTA-only work identity', async () => {
		runMutation
			.mockResolvedValueOnce({ token: 'reentry-token-1', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ token: 'reentry-token-2', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true });
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mta',
			route: { ipPool: 'campaign' },
			organizationId: 'org-1',
			routingLease: 'lease-1',
		});
		sendProviderDispatch
			.mockResolvedValueOnce({
				result: {
					success: false,
					errorCode: 'SERVER_ERROR',
					errorMessage: 'request outcome unknown',
					acceptanceUnknown: true,
				},
				providerType: 'mta',
				latencyMs: 10,
				attempts: 3,
			})
			.mockResolvedValueOnce({
				result: { success: true, id: 'send_send-row-1' },
				providerType: 'mta',
				latencyMs: 5,
				attempts: 1,
			});

		const unknown = await dispatchGovernedEmail(ctx, baseRequest);
		expect(unknown).toMatchObject({
			kind: 'acceptanceUnknown',
			retryState: { acceptanceReconciliation: true, workAttemptId: expect.any(String) },
		});
		if (unknown.kind !== 'acceptanceUnknown') throw new Error('expected ambiguity');
		const accepted = await dispatchGovernedEmail(ctx, {
			...baseRequest,
			retryState: unknown.retryState,
		});

		const firstExtras = sendProviderDispatch.mock.calls[0]![3] as { workAttemptId: string };
		const secondExtras = sendProviderDispatch.mock.calls[1]![3] as { workAttemptId: string };
		expect(secondExtras.workAttemptId).toBe(firstExtras.workAttemptId);
		expect(resolveLastMileRouting.mock.calls[1]![1]).toMatchObject({
			workAttemptId: firstExtras.workAttemptId,
			mtaReconciliation: true,
		});
		expect(accepted).toMatchObject({ kind: 'accepted', isCustodyHandoff: true });
	});

	it('holds a send under a safety pause without spending its routing attempts', async () => {
		// Eight 60-second attempts would terminalize the send ~7 minutes in —
		// inside a single deliverability signal's own 10-minute freshness window,
		// so the "pause" would still destroy the mail, just later.
		resolveLastMileRouting.mockResolvedValue({
			kind: 'defer',
			retryAfterMs: 600_000,
			hold: 'routing_policy',
			origin: 'local',
		});

		const result = await dispatchGovernedEmail(ctx, {
			...baseRequest,
			retryState: { attempt: 4, startedAt: Date.now(), idempotencyKey: 'send_send-row-1' },
		});

		expect(result).toMatchObject({
			kind: 'deferred',
			retryAfterMs: 600_000,
			// The origin travels to the completion callback, which is the only place
			// gate 2's numerator can be written from — a hold this deployment chose
			// is not the destination throttling it.
			deferralOrigin: 'local',
			// The cause travels too, so a hold that outlives the deadline fails
			// under a code that names it.
			hold: 'routing_policy',
			retryState: { attempt: 4 },
		});
	});

	it('holds a send while the MTA is unreachable without spending its routing attempts', async () => {
		resolveLastMileRouting.mockResolvedValue({
			kind: 'defer',
			retryAfterMs: 120_000,
			hold: 'mta_unreachable',
			origin: 'local',
		});

		const result = await dispatchGovernedEmail(ctx, {
			...baseRequest,
			retryState: { attempt: 8, startedAt: Date.now(), idempotencyKey: 'send_send-row-1' },
		});

		expect(result).toMatchObject({
			kind: 'deferred',
			retryAfterMs: 120_000,
			deferralOrigin: 'local',
			hold: 'mta_unreachable',
			retryState: { attempt: 8 },
		});
		expect(sendProviderDispatch).not.toHaveBeenCalled();
	});

	it('delivers exactly once after an MTA outage that outlasts eight re-entries', async () => {
		// Twelve held re-entries ten minutes apart: a two-hour outage, well past
		// the eight-attempt routing cap and well inside the delivery deadline.
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
		const HELD_ATTEMPTS = 12;
		resolveLastMileRouting.mockImplementation(async () =>
			resolveLastMileRouting.mock.calls.length <= HELD_ATTEMPTS
				? { kind: 'defer', retryAfterMs: 600_000, hold: 'mta_unreachable', origin: 'local' }
				: {
						kind: 'ready',
						providerKind: 'mta',
						route: { ipPool: 'campaign' },
						organizationId: 'org-1',
						routingLease: 'lease-1',
					}
		);
		runMutation.mockImplementation(async (ref) =>
			getFunctionName(ref) === BIND_PROVIDER_IDENTITY
				? { ok: true }
				: { token: 'reentry-token', expiresAt: Date.now() }
		);
		onTestFinished(() => {
			runMutation.mockReset();
			runMutation.mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() });
		});
		sendProviderDispatch.mockResolvedValue({
			result: { success: true, id: 'send_send-row-1' },
			providerType: 'mta',
			latencyMs: 5,
			attempts: 1,
		});

		let retryState: WorkerRetryState | undefined;
		const results: Array<Awaited<ReturnType<typeof dispatchGovernedEmail>>> = [];
		for (let reentry = 0; reentry <= HELD_ATTEMPTS; reentry += 1) {
			const result = await dispatchGovernedEmail(ctx, {
				...baseRequest,
				...(retryState ? { retryState } : {}),
			});
			results.push(result);
			if (result.kind !== 'deferred') break;
			// The completion callback's own decision, as it would run for this result.
			const { step } = planCompletionOutcome({
				outcome: result,
				send: { status: 'queued' },
				now: Date.now(),
				isEnvelopeStripped: false,
			});
			if (step.kind !== 'scheduleRetry') {
				throw new Error(`held send terminalized on re-entry ${reentry + 1}: ${step.kind}`);
			}
			retryState = step.retryState;
			await vi.advanceTimersByTimeAsync(step.delayMs);
		}

		expect(results).toHaveLength(HELD_ATTEMPTS + 1);
		expect(results[results.length - 1]).toMatchObject({
			kind: 'accepted',
			providerMessageId: 'send_send-row-1',
		});
		expect(sendProviderDispatch).toHaveBeenCalledOnce();
		// One message, one idempotency key, across every re-entry.
		expect(resolveLastMileRouting.mock.calls.map(([, routing]) => routing.idempotencyKey)).toEqual(
			Array(HELD_ATTEMPTS + 1).fill('send_send-row-1')
		);
	});

	describe('a relay that declines the message for now', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
		});

		function relayAnswers(result: Record<string, unknown>) {
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'ses',
				route: null,
				organizationId: 'org-1',
			});
			sendProviderDispatch.mockResolvedValue({
				result: { success: false, errorMessage: 'declined', ...result },
				providerType: 'ses',
				latencyMs: 5,
				attempts: 1,
			});
		}
		const dispatchAfter = (waitedMs: number) =>
			dispatchGovernedEmail(ctx, {
				...baseRequest,
				retryState: {
					attempt: 8,
					startedAt: Date.now() - waitedMs,
					idempotencyKey: 'send_send-row-1',
				},
			});

		it.each([
			{
				errorCode: 'RATE_LIMIT',
				errorMessage: '454 Throttling failure: Maximum sending rate exceeded.',
				hold: 'relay_throttled',
			},
			{
				errorCode: 'RATE_LIMIT',
				errorMessage: '454 Throttling failure: Daily message quota exceeded.',
				hold: 'relay_quota_used',
			},
			{
				errorCode: 'RATE_LIMIT',
				errorMessage: '550 5.4.5 Daily user sending limit exceeded.',
				hold: 'relay_quota_used',
			},
			{
				errorCode: 'ACCOUNT_PAUSED',
				errorMessage: 'Sending paused for this account.',
				hold: 'relay_account_paused',
			},
			{ errorCode: 'SERVER_ERROR', errorMessage: 'declined', hold: 'relay_unavailable' },
		])('holds the send as $hold on "$errorMessage"', async ({ errorCode, errorMessage, hold }) => {
			relayAnswers({ errorCode, errorMessage, notAccepted: true });

			expect(await dispatchAfter(0)).toMatchObject({
				kind: 'deferred',
				retryAfterMs: 60_000,
				// The relay account's own limit: gate 2 must not count it.
				deferralOrigin: 'local',
				hold,
				providerType: 'ses',
				// The last routing attempt is kept, so only the deadline ends the wait.
				retryState: { attempt: 8, idempotencyKey: 'send_send-row-1' },
			});
		});

		describe('a fallback that does not accept this deployment', () => {
			const refusals = [
				{ errorCode: 'INVALID_SENDER', errorMessage: 'The example.com domain is not verified' },
				{ errorCode: 'AUTH_FAILED', errorMessage: 'API key is invalid' },
			];
			const chosenAsFallback = () =>
				resolveLastMileRouting.mockResolvedValue({
					kind: 'ready',
					providerKind: 'ses',
					route: {
						providerType: 'ses',
						source: 'deliverability_fallback',
						deliverabilityReason: 'warmup_overflow',
					},
					organizationId: 'org-1',
				});

			it.each(refusals)('keeps the message after "$errorMessage"', async (refusal) => {
				relayAnswers(refusal);
				chosenAsFallback();

				expect(await dispatchAfter(0)).toMatchObject({
					kind: 'deferred',
					hold: 'relay_refused',
					providerType: 'ses',
					deferralOrigin: 'local',
					retryState: { attempt: 8 },
				});
			});

			it.each(refusals)('still fails it at a chosen provider: "$errorMessage"', async (refusal) => {
				relayAnswers(refusal);
				await expect(dispatchAfter(0)).rejects.toThrow(refusal.errorMessage);
			});

			it('never sends again what the fallback may already have', async () => {
				relayAnswers({ ...refusals[0], acceptanceUnknown: true });
				chosenAsFallback();
				expect(await dispatchAfter(0)).toMatchObject({ kind: 'awaitingFeedback' });
			});

			it('fails the message for what the fallback says about the recipient', async () => {
				relayAnswers({ errorCode: 'INVALID_RECIPIENT', errorMessage: 'No such user' });
				chosenAsFallback();
				await expect(dispatchAfter(0)).rejects.toThrow('No such user');
			});

			it('records why the fallback carried a message it accepted', async () => {
				chosenAsFallback();
				sendProviderDispatch.mockResolvedValue({
					result: { success: true, id: 'ses-1' },
					providerType: 'ses',
					latencyMs: 5,
					attempts: 1,
				});
				expect(await dispatchAfter(0)).toMatchObject({
					kind: 'accepted',
					providerType: 'ses',
					fallbackReason: 'warmup_overflow',
				});
			});
		});

		it.each([
			{ waitedMs: 4 * 60_000, retryAfterMs: undefined, expected: 4 * 60_000 },
			{ waitedMs: 5 * 3_600_000, retryAfterMs: undefined, expected: 10 * 60_000 },
			{ waitedMs: 0, retryAfterMs: 1_800_000, expected: 1_800_000 },
			{ waitedMs: 0, retryAfterMs: 86_400_000, expected: 3_600_000 },
		])(
			'waits $expected ms after $waitedMs ms with a Retry-After of $retryAfterMs',
			async ({ waitedMs, retryAfterMs, expected }) => {
				relayAnswers({ errorCode: 'RATE_LIMIT', notAccepted: true, retryAfterMs });
				expect(await dispatchAfter(waitedMs)).toMatchObject({ retryAfterMs: expected });
			}
		);

		it.each([
			{ errorCode: 'RATE_LIMIT' },
			{ errorCode: 'SERVER_ERROR' },
			// A permanent refusal is proven too, and still fails at once.
			{ errorCode: 'CONTENT_REJECTED', notAccepted: true },
		])('fails the send instead on $errorCode with proof $notAccepted', async (result) => {
			relayAnswers(result);
			await expect(dispatchAfter(0)).rejects.toThrow('declined');
		});
	});

	describe('a relay account with known limits', () => {
		const TAKE_SLOT = getFunctionName(internal.delivery.relayPacing.takeSlot);
		const REFRESH = getFunctionName(internal.delivery.relayPacing.refreshAccount);
		const calls = (name: string) =>
			runMutation.mock.calls
				.filter(([ref]) => getFunctionName(ref) === name)
				.map(([, args]) => args);
		const slotIs = (slot: () => unknown) =>
			runMutation.mockImplementation(async (ref) =>
				getFunctionName(ref) === TAKE_SLOT ? slot() : { token: 'reentry-token', ok: true }
			);

		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
			onTestFinished(() => {
				runMutation.mockReset();
				runMutation.mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() });
			});
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'ses',
				route: null,
				organizationId: 'org-1',
			});
			sendProviderDispatch.mockResolvedValue({
				result: { success: true, id: 'ses-1' },
				providerType: 'ses',
				latencyMs: 5,
				attempts: 1,
			});
		});

		it.each([
			{ isRelayQuotaUsed: true, hold: 'relay_quota_used', wait: 3_600_000 },
			{ isRelayQuotaUsed: undefined, hold: 'relay_throttled', wait: 90_000 },
		])('holds the send as $hold without asking the relay', async (row) => {
			const { isRelayQuotaUsed, hold, wait } = row;
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'ses',
				route: null,
				organizationId: 'org-1',
				isRelayQuotaUsed,
			});
			slotIs(() => ({ kind: 'hold', retryAfterMs: 90_000 }));
			expect(await dispatchGovernedEmail(ctx, baseRequest)).toMatchObject({
				kind: 'deferred',
				hold,
				providerType: 'ses',
				retryAfterMs: wait,
				deferralOrigin: 'local',
				retryState: { attempt: 1 },
			});
			expect(sendProviderDispatch).not.toHaveBeenCalled();
			// The held campaign still has the account read again, and takes no slot.
			expect(calls(REFRESH)).toHaveLength(isRelayQuotaUsed ? 1 : 0);
			expect(calls(TAKE_SLOT)).toHaveLength(isRelayQuotaUsed ? 0 : 1);
		});

		it('holds for the quota even when the account read cannot be requested', async () => {
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'ses',
				route: null,
				organizationId: 'org-1',
				isRelayQuotaUsed: true,
			});
			runMutation.mockImplementation(async (ref) => {
				if (getFunctionName(ref) === REFRESH) throw new Error('write conflict');
				return { token: 'reentry-token', ok: true };
			});
			expect(await dispatchGovernedEmail(ctx, baseRequest)).toMatchObject({
				kind: 'deferred',
				hold: 'relay_quota_used',
			});
			expect(sendProviderDispatch).not.toHaveBeenCalled();
		});

		it.each([
			{ messageType: 'campaign' as const, stream: 'campaign' },
			{ messageType: 'transactional' as const, stream: 'transactional' },
			{ messageType: 'automation' as const, stream: 'transactional' },
		])('takes a $stream slot for $messageType mail', async ({ messageType, stream }) => {
			slotIs(() => ({ kind: 'go', waitMs: 0 }));
			await dispatchGovernedEmail(ctx, { ...baseRequest, messageType });
			expect(calls(TAKE_SLOT)).toEqual([{ providerType: 'ses', stream }]);
		});

		it('hands the message over once its slot has come', async () => {
			slotIs(() => ({ kind: 'go', waitMs: 4_000 }));
			const sending = dispatchGovernedEmail(ctx, baseRequest);
			await vi.advanceTimersByTimeAsync(3_999);
			expect(sendProviderDispatch).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(await sending).toMatchObject({ kind: 'accepted', providerMessageId: 'ses-1' });
		});

		it('sends unpaced when no slot can be taken', async () => {
			slotIs(() => {
				throw new Error('write conflict');
			});
			expect(await dispatchGovernedEmail(ctx, baseRequest)).toMatchObject({ kind: 'accepted' });
			expect(calls(TAKE_SLOT)).toHaveLength(1);
		});

		it('takes no slot for the built-in MTA, which paces itself', async () => {
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'mta',
				route: null,
				organizationId: 'org-1',
				routingLease: 'lease-1',
			});
			slotIs(() => ({ kind: 'hold', retryAfterMs: 90_000 }));
			expect(await dispatchGovernedEmail(ctx, baseRequest)).toMatchObject({ kind: 'accepted' });
			expect(calls(TAKE_SLOT)).toHaveLength(0);
		});
	});

	describe('an MTA that does not take the message', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
			runMutation.mockImplementation(async (ref) =>
				getFunctionName(ref) === BIND_PROVIDER_IDENTITY
					? { ok: true }
					: { token: 'reentry-token', expiresAt: Date.now() }
			);
			onTestFinished(() => {
				runMutation.mockReset();
				runMutation.mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() });
			});
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'mta',
				route: { ipPool: 'campaign' },
				organizationId: 'org-1',
				routingLease: 'lease-1',
			});
		});

		const dispatchAgainst = (
			result: Record<string, unknown>,
			retryState: Partial<WorkerRetryState> = {}
		) => {
			sendProviderDispatch.mockResolvedValue({
				result: { success: false, errorMessage: 'declined', ...result },
				providerType: 'mta',
				latencyMs: 5,
				attempts: 3,
			});
			return dispatchGovernedEmail(ctx, {
				...baseRequest,
				retryState: {
					attempt: 8,
					startedAt: Date.now() - 4 * 60_000,
					idempotencyKey: 'send_send-row-1',
					...retryState,
				},
			});
		};

		it.each([
			{ errorCode: 'RATE_LIMIT', hold: 'mta_busy' },
			{ errorCode: 'SERVER_ERROR', hold: 'mta_unreachable' },
		])('holds the send on a proven $errorCode', async ({ errorCode, hold }) => {
			const result = await dispatchAgainst({ errorCode, notAccepted: true });

			expect(result).toMatchObject({
				kind: 'deferred',
				retryAfterMs: 4 * 60_000,
				// Our own outage: gate 2 must not count it against the domain.
				deferralOrigin: 'local',
				hold,
				retryState: { attempt: 8, idempotencyKey: 'send_send-row-1' },
			});
			if (result.kind !== 'deferred') throw new Error('expected a hold');
			// Nothing was accepted, so the next attempt is new work, free to take another route.
			expect(result.retryState).not.toHaveProperty('workAttemptId');
			expect(result.retryState).not.toHaveProperty('acceptanceReconciliation');
		});

		it('replays an open acceptance at the pace of a hold, under the same work identity', async () => {
			expect(
				await dispatchAgainst(
					{ errorCode: 'ROUTING_DEFERRED', acceptanceUnknown: true },
					{ workAttemptId: 'work-1' }
				)
			).toMatchObject({
				kind: 'acceptanceUnknown',
				workAttemptId: 'work-1',
				retryAfterMs: 4 * 60_000,
				retryState: { workAttemptId: 'work-1', acceptanceReconciliation: true },
			});
		});

		it('honours the wait the MTA names for a pending intake', async () => {
			expect(
				await dispatchAgainst({
					errorCode: 'SERVER_ERROR',
					acceptanceUnknown: true,
					retryAfterMs: 1_000,
				})
			).toMatchObject({ kind: 'acceptanceUnknown', retryAfterMs: 1_000 });
		});

		it('does not take a refused replay as proof about the attempt it replays', async () => {
			expect(
				await dispatchAgainst(
					{ errorCode: 'RATE_LIMIT', notAccepted: true },
					{ workAttemptId: 'work-1', acceptanceReconciliation: true }
				)
			).toMatchObject({
				kind: 'acceptanceUnknown',
				workAttemptId: 'work-1',
				retryState: { workAttemptId: 'work-1', acceptanceReconciliation: true },
			});
		});
	});

	it('still spends an attempt on ordinary routing churn', async () => {
		resolveLastMileRouting.mockResolvedValue({
			kind: 'defer',
			retryAfterMs: 30_000,
			origin: 'governed',
		});

		const result = await dispatchGovernedEmail(ctx, {
			...baseRequest,
			retryState: { attempt: 4, startedAt: Date.now(), idempotencyKey: 'send_send-row-1' },
		});

		expect(result).toMatchObject({
			kind: 'deferred',
			deferralOrigin: 'governed',
			retryState: { attempt: 5 },
		});
	});

	it('gives a routing re-entry successor a work attempt of its own', async () => {
		// A re-entry successor that inherited `workAttemptId` would dedupe against
		// the intake receipt of the job that just surrendered ownership: the MTA
		// answers `deduplicated: true`, Convex marks the Send accepted for
		// delivery, no MTA work exists, and the Send waits `queued` for a webhook
		// that can never arrive. The handoff is always pre-SMTP, so the
		// reconciliation the flag was waiting on is resolved too.
		runMutation
			.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true });
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mta',
			route: { ipPool: 'campaign' },
			routingLease: { token: 'lease-1' },
		});
		sendProviderDispatch.mockResolvedValue({
			result: { success: true, id: 'send_send-row-1' },
			providerType: 'mta',
			latencyMs: 5,
			attempts: 1,
		});

		await dispatchGovernedEmail(ctx, {
			...baseRequest,
			retryState: {
				attempt: 2,
				startedAt: Date.now(),
				idempotencyKey: 'send_send-row-1',
				workAttemptId: 'work-attempt-from-the-unknown-acceptance',
				acceptanceReconciliation: true,
			},
		});

		// This attempt still reuses the identity it is reconciling…
		const extras = sendProviderDispatch.mock.calls[0]![3] as {
			workAttemptId: string;
			routingReentry: { retryState: Record<string, unknown> };
		};
		expect(extras.workAttemptId).toBe('work-attempt-from-the-unknown-acceptance');

		// …but what it hands a successor must not carry that identity onward, and
		// the snapshot digest must cover the same bytes the MTA will echo.
		const snapshotArgs = runMutation.mock.calls[0]![1] as {
			retryState: Record<string, unknown>;
		};
		expect(Object.keys(snapshotArgs.retryState).sort()).toEqual([
			'attempt',
			'idempotencyKey',
			'startedAt',
		]);
		expect(extras.routingReentry.retryState).toEqual(snapshotArgs.retryState);
	});

	it.each([
		{ offset: GOVERNED_MTA_MAX_MESSAGE_AGE_MS - 1, accepted: true },
		{ offset: GOVERNED_MTA_MAX_MESSAGE_AGE_MS, accepted: false },
		{ offset: GOVERNED_MTA_MAX_MESSAGE_AGE_MS + 1, accepted: false },
	])(
		'enforces the cumulative delivery deadline at offset $offset',
		async ({ offset, accepted }) => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-01T00:00:00Z'));
			const now = Date.now();
			resolveLastMileRouting.mockResolvedValue({
				kind: 'defer',
				retryAfterMs: 30_000,
				origin: 'governed',
			});
			const request = {
				...baseRequest,
				retryState: {
					attempt: 2,
					startedAt: now - offset,
					idempotencyKey: 'send_original',
				},
			};

			if (accepted) {
				await expect(dispatchGovernedEmail(ctx, request)).resolves.toMatchObject({
					kind: 'deferred',
					retryState: { startedAt: now - offset },
				});
				expect(resolveLastMileRouting).toHaveBeenCalledOnce();
			} else {
				await expect(dispatchGovernedEmail(ctx, request)).rejects.toThrow(
					'Governed delivery deadline expired.'
				);
				expect(resolveLastMileRouting).not.toHaveBeenCalled();
			}
		}
	);
	describe('relay arm — the custom return path (plan G-08)', () => {
		function relayRouting(relayReturnPathHost: string | undefined) {
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind: 'smtp',
				route: null,
				organizationId: 'org-1',
				relayReturnPathHost,
			});
			sendProviderDispatch.mockResolvedValue({
				result: { success: true, id: 'relay-message-id' },
				providerType: 'smtp',
				latencyMs: 7,
				attempts: 1,
			});
		}

		function dispatchedExtras(): unknown {
			// Indexed rather than `.at(-1)`: convex/tsconfig.json's `lib` stops at
			// ES2021, so `Array.prototype.at` is not in the type set here.
			const calls = sendProviderDispatch.mock.calls;
			return calls[calls.length - 1]?.[3];
		}

		it('passes the authorised return-path host through to SmtpExtras', async () => {
			relayRouting('bounces.example.com');
			await dispatchGovernedEmail(ctx, baseRequest);
			expect(sendProviderDispatch).toHaveBeenCalledWith(ctx, 'smtp', expect.anything(), {
				returnPathHost: 'bounces.example.com',
			});
			expect(dispatchedExtras()).toEqual({ returnPathHost: 'bounces.example.com' });
		});

		it('fails closed to the composer envelope sender when no host was authorised', async () => {
			relayRouting(undefined);
			await dispatchGovernedEmail(ctx, baseRequest);
			expect(dispatchedExtras()).toEqual({});
		});

		it('reads the capability from the ROUTING result — no extra query per send', async () => {
			// The routing pass already ran a query; a second round trip on the hot
			// send path to read a deployment-scoped fact would be pure overhead. The
			// ctx here deliberately has NO runQuery, so a reintroduced read throws.
			relayRouting('bounces.example.com');
			await expect(dispatchGovernedEmail(ctx, baseRequest)).resolves.toMatchObject({
				kind: 'accepted',
				providerType: 'smtp',
			});
			expect((ctx as unknown as { runQuery?: unknown }).runQuery).toBeUndefined();
		});
	});

	/**
	 * AN AMBIGUOUS TIMEOUT ON A RELAY.
	 *
	 * The MTA reconciles by REPLAYING the attempt — its idempotency key is the MTA
	 * message id, so a repeat costs nothing. Mandrill's `send-raw` has no
	 * idempotency surface at all, so the same replay would double-deliver. Before
	 * this branch existed the ambiguity fell through to `throw`, `completeSend`
	 * terminalized the row `failed`/`WORKPOOL_FAILED`, and `failed` is terminal —
	 * the row claimed a definite non-delivery for a message that may have been
	 * delivered and closed itself to every later transition.
	 */
	describe('ambiguous acceptance on a non-MTA transport', () => {
		function ambiguousRouting(providerKind: 'smtp' | 'mandrill') {
			resolveLastMileRouting.mockResolvedValue({
				kind: 'ready',
				providerKind,
				route: null,
				organizationId: 'org-1',
			});
			sendProviderDispatch.mockResolvedValue({
				result: {
					success: false,
					errorCode: 'AMBIGUOUS_TIMEOUT',
					errorMessage: 'Mandrill send timed out',
					acceptanceUnknown: true,
				},
				providerType: providerKind,
				latencyMs: 30_000,
				attempts: 1,
			});
		}

		it('parks a feedback-capable relay send instead of terminalizing it', async () => {
			ambiguousRouting('mandrill');
			const startedAt = Date.now() - 5_000;

			const result = await dispatchGovernedEmail(ctx, {
				...baseRequest,
				retryState: { attempt: 1, startedAt, idempotencyKey: 'send_send-row-1' },
			});

			expect(result).toEqual({
				kind: 'awaitingFeedback',
				providerType: 'mandrill',
				startedAt,
				retryState: { attempt: 1, startedAt, idempotencyKey: 'send_send-row-1' },
			});
		});

		it('carries NOTHING a caller could re-dispatch from', async () => {
			// The lost response may sit on top of an accepted and delivered
			// message. The absence of an envelope and of a provider message id is the
			// structural guarantee — not a comment asking the callback to behave.
			ambiguousRouting('mandrill');
			const result = await dispatchGovernedEmail(ctx, baseRequest);
			expect('envelopeInput' in result).toBe(false);
			expect('providerMessageId' in result).toBe(false);
			expect('retryAfterMs' in result).toBe(false);
			expect(sendProviderDispatch).toHaveBeenCalledOnce();
		});

		it('does not park a transport with no feedback channel to wait for', async () => {
			// A bring-your-own SMTP relay reports nothing out of band
			// (`hasProviderFeedback: false`), so parking it would only delay the same
			// answer by the delivery deadline. Unchanged: it throws.
			ambiguousRouting('smtp');
			await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow(
				'Mandrill send timed out'
			);
		});
	});
});

/**
 * A PROVIDER REFUSAL CARRYING A SUPPRESSION. Mandrill refuses an
 * address off its reject list in the send response itself; the refusal is
 * mirrored there, before the send fails, and the Send is left alone.
 */
describe('a provider refusal that carries a suppression', () => {
	const ADD_BLOCK = getFunctionName(internal.blockedEmails.events.addFromEvent);
	const UNSUBSCRIBE = getFunctionName(
		internal.delivery.unsubscribeQueries.processUnsubscribeByEmail
	);

	beforeEach(() => {
		resolveLastMileRouting.mockReset();
		sendProviderDispatch.mockReset();
		runMutation.mockClear();
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mandrill',
			route: null,
			organizationId: 'org-1',
		});
	});

	const refusal = (extra: Record<string, unknown>) => ({
		result: {
			success: false,
			errorCode: 'INVALID_RECIPIENT',
			errorMessage: 'Mandrill rejected: hard-bounce',
			...extra,
		},
		providerType: 'mandrill',
		latencyMs: 40,
		attempts: 1,
	});

	const callsTo = (name: string) =>
		runMutation.mock.calls.filter(([ref]) => getFunctionName(ref) === name);

	it('blocks the recipient, then fails the send as before', async () => {
		sendProviderDispatch.mockResolvedValue(
			refusal({ suppression: { reason: 'hard_bounce', evidence: 'MANDRILL_REJECT_HARD_BOUNCE' } })
		);

		await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow(
			'Mandrill rejected: hard-bounce'
		);

		expect(callsTo(ADD_BLOCK)).toEqual([
			[
				expect.anything(),
				{
					email: 'recipient@example.com',
					reason: 'bounced',
					bounceType: 'hard',
					eventAt: expect.any(Number),
					provenance: {
						provider: 'mandrill',
						source: 'send_response',
						evidence: 'MANDRILL_REJECT_HARD_BOUNCE',
					},
				},
			],
		]);
	});

	it('routes an unsub refusal through the consent path', async () => {
		sendProviderDispatch.mockResolvedValue(
			refusal({ suppression: { reason: 'unsubscribed', evidence: 'MANDRILL_REJECT_UNSUB' } })
		);

		await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow();

		expect(callsTo(UNSUBSCRIBE)).toEqual([
			[expect.anything(), { email: 'recipient@example.com', eventAt: expect.any(Number) }],
		]);
		expect(callsTo(ADD_BLOCK)).toEqual([]);
	});

	it('writes nothing for a refusal without a suppression, or for a seed probe', async () => {
		sendProviderDispatch.mockResolvedValue(refusal({}));
		await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow();

		sendProviderDispatch.mockResolvedValue(
			refusal({ suppression: { reason: 'hard_bounce', evidence: 'MANDRILL_REJECT_HARD_BOUNCE' } })
		);
		await expect(
			dispatchGovernedEmail(ctx, {
				...baseRequest,
				sendRef: { kind: 'seedProbe' as const, id: 'probe-1' as never },
			})
		).rejects.toThrow();

		expect(callsTo(ADD_BLOCK)).toEqual([]);
		expect(callsTo(UNSUBSCRIBE)).toEqual([]);
	});

	// Through the REAL adapter's answer: the only write is the suppression. The
	// Send keeps no provider id, so a lost completion still reaches the
	// lost-send sweep exactly as before.
	it('writes only the suppression for a real Mandrill rejection, never the Send', async () => {
		vi.stubEnv('MANDRILL_API_KEY', 'mandrill-test-key');
		const realFetch = global.fetch;
		global.fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify([
					{
						email: 'recipient@example.com',
						status: 'rejected',
						_id: 'refused-1',
						reject_reason: 'hard-bounce',
					},
				]),
				{ status: 200 }
			)
		) as unknown as typeof fetch;
		const { mandrillSendProvider, _resetMandrillConfigCacheForTests } =
			await import('../../lib/sendProviders/mandrill');
		const { resolveSendTransport } = await import('../../lib/sendProviders/transports');
		let result;
		try {
			result = await mandrillSendProvider.sendEmail(resolveSendTransport('mandrill'), {
				to: 'recipient@example.com',
				from: 'sender@example.com',
				subject: 'Subject',
				html: '<p>Body</p>',
				text: 'Body',
			});
		} finally {
			global.fetch = realFetch;
			_resetMandrillConfigCacheForTests();
			vi.unstubAllEnvs();
		}
		sendProviderDispatch.mockResolvedValue({
			result,
			providerType: 'mandrill',
			latencyMs: 40,
			attempts: 1,
		});

		await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow();

		expect(runMutation.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual([
			getFunctionName(internal.delivery.routingReentry.issueSnapshot),
			getFunctionName(internal.delivery.relayPacing.takeSlot),
			ADD_BLOCK,
		]);
	});

	it("still throws the provider's error when the suppression write fails", async () => {
		sendProviderDispatch.mockResolvedValue(
			refusal({ suppression: { reason: 'hard_bounce', evidence: 'MANDRILL_REJECT_HARD_BOUNCE' } })
		);
		runMutation.mockImplementation(async (ref) => {
			if (getFunctionName(ref) === ADD_BLOCK) throw new Error('fenced');
			return { token: 'reentry-token', expiresAt: Date.now() };
		});

		await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow(
			'Mandrill rejected: hard-bounce'
		);
		runMutation.mockReset();
		runMutation.mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() });
	});
});

/**
 * THE GOVERNED BOUNDARY ASKS THE CATALOG, NOT THE KIND.
 *
 * Four behaviours in `governedDispatch.ts` follow the catalog's declared
 * semantics, never `providerKind === 'mta'`: the pre-dispatch identity binding, the message-id
 * substitution, `isCustodyHandoff`, and the replay-reconciliation arm of an
 * ambiguous acceptance. Each case below drives a send whose DECLARED semantics
 * contradict its kind — custody on a relay, none on the MTA — so the suite fails
 * against the identity checks and passes only against declarations.
 *
 * It shares the harness above deliberately. Two harnesses for one function
 * drift: the suite above is the one that pins the full `resolveLastMileRouting`
 * argument shape, and a change to that call must keep satisfying both halves at
 * once rather than whichever file the author happened to open.
 */
describe('reads the declared dispatch semantics, not the kind', () => {
	const IDEMPOTENCY_KEY = 'send_send-row-1';
	const SEND_REF = baseRequest.sendRef;

	function declare(acceptanceSemantics: AcceptanceSemantics, messageIdSource: MessageIdSource) {
		declared.current = { acceptanceSemantics, messageIdSource };
	}

	function routeTo(providerKind: SendProviderKind) {
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind,
			route: null,
			organizationId: 'org-1',
		});
	}

	function providerAnswers(providerType: SendProviderKind, result: Record<string, unknown>) {
		sendProviderDispatch.mockResolvedValue({ result, providerType, latencyMs: 9, attempts: 1 });
	}

	/**
	 * The arguments of every call to the identity-binding mutation, matched on
	 * the FUNCTION REFERENCE. Matching on "the call that carries a
	 * providerMessageId" would keep passing if the boundary swapped in a
	 * different mutation, which is the one thing this assertion is for.
	 */
	function identityBindings(): unknown[] {
		return runMutation.mock.calls
			.filter((call) => getFunctionName(call[0]) === BIND_PROVIDER_IDENTITY)
			.map((call) => call[1]);
	}

	beforeEach(() => {
		declared.current = null;
		resolveLastMileRouting.mockReset();
		sendProviderDispatch.mockReset();
		runMutation.mockReset();
		runMutation.mockImplementation(async (ref: unknown) =>
			getFunctionName(ref as Parameters<typeof getFunctionName>[0]) === BIND_PROVIDER_IDENTITY
				? { ok: true }
				: { token: 'reentry-token', expiresAt: Date.now() }
		);
	});

	// Restores the module-level default the suite above relies on, so this block
	// stays movable and order-independent.
	afterEach(() => {
		runMutation.mockReset();
		runMutation.mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() });
	});

	describe('a transport that DECLARES custody — proven on a relay kind', () => {
		beforeEach(() => {
			declare('accepted', 'idempotency-key');
			routeTo('smtp');
		});

		it('binds the pre-assigned identity before crossing the network', async () => {
			providerAnswers('smtp', { success: true, id: 'relay-assigned-id' });

			await dispatchGovernedEmail(ctx, baseRequest);

			expect(identityBindings()).toEqual([{ send: SEND_REF, providerMessageId: IDEMPOTENCY_KEY }]);
		});

		it('refuses to send when the binding is rejected', async () => {
			// `identity_conflict` means this Send is already bound to a DIFFERENT
			// provider message id — a re-dispatch of mail that already left. Logging
			// and sending anyway would re-mail the recipient, so the boundary throws
			// before the network crossing.
			runMutation.mockImplementation(async (ref: unknown) =>
				getFunctionName(ref as Parameters<typeof getFunctionName>[0]) === BIND_PROVIDER_IDENTITY
					? { ok: false, reason: 'identity_conflict' }
					: { token: 'reentry-token', expiresAt: Date.now() }
			);
			providerAnswers('smtp', { success: true, id: 'relay-assigned-id' });

			// The wording still names the MTA because it names the MUTATION that
			// rejected (`bindMtaProviderIdentity`), which is itself still MTA-shaped
			// — item 2 of the PREREQUISITES note on `AcceptanceSemantics`. Both move
			// in the same change; this pin is the reminder that they must.
			await expect(dispatchGovernedEmail(ctx, baseRequest)).rejects.toThrow(
				'Unable to bind MTA provider identity: identity_conflict'
			);
			expect(sendProviderDispatch).not.toHaveBeenCalled();
		});

		it('records OUR id, not the one the response carried', async () => {
			providerAnswers('smtp', { success: true, id: 'a-dedup-sentinel' });

			expect(await dispatchGovernedEmail(ctx, baseRequest)).toEqual({
				kind: 'accepted',
				providerMessageId: IDEMPOTENCY_KEY,
				providerType: 'smtp',
				sendLatencyMs: 9,
				isCustodyHandoff: true,
			});
		});

		it('replays an ambiguous acceptance instead of parking it', async () => {
			providerAnswers('smtp', {
				success: false,
				errorCode: 'AMBIGUOUS_TIMEOUT',
				errorMessage: 'request outcome unknown',
				acceptanceUnknown: true,
			});

			const result = await dispatchGovernedEmail(ctx, baseRequest);

			expect(result).toMatchObject({
				kind: 'acceptanceUnknown',
				providerMessageId: IDEMPOTENCY_KEY,
				workAttemptId: expect.any(String),
				envelopeInput,
				retryState: { acceptanceReconciliation: true },
			});
			// The park arm is the OTHER answer to the same ambiguity; a custody
			// transport must not take it, or the reconciliation never happens.
			expect(result.kind).not.toBe('awaitingFeedback');
		});
	});

	describe('a transport that declares NO custody — proven on the MTA kind', () => {
		beforeEach(() => {
			declare('unknown-on-timeout', 'provider');
			routeTo('mta');
		});

		it('binds no identity — the id does not exist until the response carries it', async () => {
			providerAnswers('mta', { success: true, id: 'provider-assigned-id' });

			await dispatchGovernedEmail(ctx, baseRequest);

			expect(identityBindings()).toEqual([]);
		});

		it('records the provider id and claims no acceptance', async () => {
			providerAnswers('mta', { success: true, id: 'provider-assigned-id' });

			const result = await dispatchGovernedEmail(ctx, baseRequest);

			// STATED, not inferred from a missing key: `sendCompletion` switches on
			// `kind` and then reads this boolean, so "no custody" has to be said out
			// loud rather than left to the absence of a marker.
			expect(result).toEqual({
				kind: 'accepted',
				providerMessageId: 'provider-assigned-id',
				providerType: 'mta',
				sendLatencyMs: 9,
				isCustodyHandoff: false,
			});
		});
	});

	/**
	 * TWO FIELDS, TWO BEHAVIOURS — steered apart.
	 *
	 * The two blocks above move both declarations together, so every behaviour
	 * there correlates with BOTH flags and a boundary that conflated them would
	 * still pass. This one splits the pair: the id is ours (so the identity IS
	 * bound and substituted) while acceptance is unknown-on-timeout (so nothing is
	 * accepted and the ambiguity PARKS rather than replays). Any single predicate
	 * driving all four behaviours fails at least one case here.
	 *
	 * `CoreSendProviderCatalogEntry` deliberately forbids this pairing for a kind
	 * that ships in this repo — see the union's doc block — but a bundled plugin
	 * entry is untyped and can present it, and the widening the doc block
	 * describes must stay a type change rather than a behaviour change. Steering
	 * the accessors is how that stays true without shipping such a kind.
	 */
	describe('a transport whose declarations are MIXED — our id, no custody', () => {
		beforeEach(() => {
			// Contradicts the MTA on the acceptance half only: a kind whose feedback
			// channel exists (`hasProviderFeedback: true`), so the park arm is
			// reachable and the assertion is about custody rather than about having
			// nowhere to park.
			declare('unknown-on-timeout', 'idempotency-key');
			routeTo('mta');
		});

		it('binds the pre-assigned identity — that follows the id, not the custody', async () => {
			providerAnswers('mta', { success: true, id: 'provider-assigned-id' });

			await dispatchGovernedEmail(ctx, baseRequest);

			expect(identityBindings()).toEqual([{ send: SEND_REF, providerMessageId: IDEMPOTENCY_KEY }]);
		});

		it('records OUR id and still claims no acceptance', async () => {
			providerAnswers('mta', { success: true, id: 'a-dedup-sentinel' });

			const result = await dispatchGovernedEmail(ctx, baseRequest);

			expect(result).toEqual({
				kind: 'accepted',
				providerMessageId: IDEMPOTENCY_KEY,
				providerType: 'mta',
				sendLatencyMs: 9,
				isCustodyHandoff: false,
			});
		});

		it('parks an ambiguous acceptance — a pre-assigned id is not permission to replay', async () => {
			providerAnswers('mta', {
				success: false,
				errorCode: 'AMBIGUOUS_TIMEOUT',
				errorMessage: 'request outcome unknown',
				acceptanceUnknown: true,
			});

			const result = await dispatchGovernedEmail(ctx, baseRequest);

			expect(result).toEqual({
				kind: 'awaitingFeedback',
				providerType: 'mta',
				startedAt: expect.any(Number),
				retryState: expect.objectContaining({ idempotencyKey: IDEMPOTENCY_KEY }),
			});
			// Knowing the id says nothing about whether the intake is re-askable:
			// only the acceptance declaration does, and it said no.
			expect(
				(result as { retryState: WorkerRetryState }).retryState.acceptanceReconciliation
			).toBeUndefined();
		});
	});

	describe('the shipped declarations keep the shipped behaviour', () => {
		it('the own MTA still binds, substitutes, and reports acceptance', async () => {
			routeTo('mta');
			providerAnswers('mta', { success: true, id: 'mta-dedup-sentinel' });

			const result = await dispatchGovernedEmail(ctx, baseRequest);

			expect(identityBindings()).toEqual([{ send: SEND_REF, providerMessageId: IDEMPOTENCY_KEY }]);
			expect(result).toEqual({
				kind: 'accepted',
				providerMessageId: IDEMPOTENCY_KEY,
				providerType: 'mta',
				sendLatencyMs: 9,
				isCustodyHandoff: true,
			});
		});

		it('a relay still records the id its send produced, unbound and unaccepted', async () => {
			routeTo('smtp');
			providerAnswers('smtp', { success: true, id: 'relay-message-id' });

			const result = await dispatchGovernedEmail(ctx, baseRequest);

			expect(identityBindings()).toEqual([]);
			expect(result).toEqual({
				kind: 'accepted',
				providerMessageId: 'relay-message-id',
				providerType: 'smtp',
				sendLatencyMs: 9,
				isCustodyHandoff: false,
			});
		});
	});
});

describe('dispatchGovernedEmail correlation id', () => {
	beforeEach(() => {
		resolveLastMileRouting.mockReset();
		sendProviderDispatch.mockReset();
		runMutation.mockClear();
		runMutation
			.mockResolvedValueOnce({ token: 'reentry-token', expiresAt: Date.now() })
			.mockResolvedValueOnce({ ok: true });
		resolveLastMileRouting.mockResolvedValue({
			kind: 'ready',
			providerKind: 'mta',
			route: { ipPool: 'transactional' },
			organizationId: 'org-1',
			routingLease: 'lease-1',
		});
		sendProviderDispatch.mockResolvedValue({
			result: { success: true, id: 'mta-1' },
			providerType: 'mta',
			latencyMs: 7,
			attempts: 1,
		});
	});

	afterEach(() => vi.restoreAllMocks());

	const transactionalEnvelope: WorkerEnvelopeInput = {
		kind: 'transactional',
		emailPurpose: 'transactional',
		to: 'recipient@example.com',
		from: 'sender@example.com',
		sendId: 'txn-row-1' as Id<'transactionalSends'>,
		template: { subject: 'Subject', htmlContent: '<p>Body</p>' },
		organizationId: 'org-1',
	};

	it('carries the Send correlation id to routing and the extras, and logs the attempt once', async () => {
		const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
		// The snapshot mutation reads the Send row and hands its stored id back
		// beside the token.
		runMutation
			.mockReset()
			.mockResolvedValue({ token: 'reentry-token', expiresAt: Date.now() })
			.mockResolvedValueOnce({
				token: 'reentry-token',
				expiresAt: Date.now(),
				correlationId: 'txn_V1StGXR8_Z5jdHi6',
			})
			.mockResolvedValueOnce({ ok: true });

		await dispatchGovernedEmail(ctx, {
			...baseRequest,
			envelopeInput: transactionalEnvelope,
			messageType: 'transactional',
			sendRef: { kind: 'transactional', id: 'txn-row-1' as never },
		});

		expect(resolveLastMileRouting.mock.calls[0]?.[1]).toMatchObject({
			correlationId: 'txn_V1StGXR8_Z5jdHi6',
		});
		expect(sendProviderDispatch.mock.calls[0]?.[3]).toMatchObject({
			correlationId: 'txn_V1StGXR8_Z5jdHi6',
		});
		// The id is a log key only: the idempotency key and the re-entry digest
		// material (the snapshot's envelope and the body's `routingReentry`) are
		// the envelope exactly as the producer queued it, without the id.
		const snapshotArgs = runMutation.mock.calls[0]?.[1] as { envelopeInput: unknown };
		expect(snapshotArgs.envelopeInput).toStrictEqual(transactionalEnvelope);
		const extras = sendProviderDispatch.mock.calls[0]?.[3] as {
			messageId: string;
			routingReentry: { envelopeInput: unknown; retryState: { idempotencyKey: string } };
		};
		expect(extras.messageId).toBe('send_txn-row-1');
		expect(extras.routingReentry.retryState.idempotencyKey).toBe('send_txn-row-1');
		expect(extras.routingReentry.envelopeInput).toStrictEqual(transactionalEnvelope);
		expect(JSON.stringify(extras.routingReentry)).not.toContain('txn_V1StGXR8_Z5jdHi6');
		const events = log.mock.calls
			.map((call) => call[0])
			.filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(events).toEqual([
			{
				event: 'delivery.dispatch.completed',
				level: 'info',
				orgId: 'org-1',
				sendId: 'txn-row-1',
				workAttemptId: expect.any(String),
				messageId: 'send_txn-row-1',
				correlationId: 'txn_V1StGXR8_Z5jdHi6',
				durationMs: 7,
				outcome: 'accepted',
				detail: { providerType: 'mta' },
			},
		]);
	});

	it('mints a per-attempt id for a send that carries none', async () => {
		vi.spyOn(console, 'info').mockImplementation(() => undefined);

		await dispatchGovernedEmail(ctx, baseRequest);

		const routed = resolveLastMileRouting.mock.calls[0]?.[1] as { correlationId?: string };
		expect(routed.correlationId).toMatch(/^dsp_[0-9a-f]{32}$/);
		expect(sendProviderDispatch.mock.calls[0]?.[3]).toMatchObject({
			correlationId: routed.correlationId,
		});
	});
});
