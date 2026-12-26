import { describe, it, expect } from 'vitest';
import {
	legalEdgesFor,
	reduceSent,
	reduceFailed,
	reduceCancelled,
	reduceBounced,
	reduceClicked,
	reduceComplained,
	reduceOpened,
	type EmailSendDoc,
	type SendRef,
	type TransactionalSendDoc,
} from '../sendLifecycle/reducers';
import { reduceDeliveryObservation } from '../sendLifecycle/deliveryObservation';
import { withoutTestSendEffects } from '../sendLifecycle/types';
import type { Effect } from '../sendLifecycle/effects';
import { WEBHOOK_EVENT_REGISTRY } from '../../webhooks/events/registry';
import type { Doc, Id } from '../../_generated/dataModel';

// Pure unit tests for the send-lifecycle reducers. These import the reducers
// DIRECTLY (no convex-test harness, no ctx/IO runner) — which is exactly what
// the reducers/effects/lookups split enables: the reducers are pure functions
// of (loaded Send, transition args) → { patch, effects, applied }. The DB-side
// behaviour is covered by the integration suites (sendLifecycle.integration,
// sendLifecycleEffects.integration); these lock in the pure-reducer contract.

const SEND_ID = 'send1' as Id<'emailSends'>;
const CAMPAIGN_ID = 'campaign1' as Id<'campaigns'>;
const CONTACT_ID = 'contact1' as Id<'contacts'>;
const TEST_SEND_ID = 'test-send-1' as Id<'transactionalSends'>;

const campaignRef: SendRef = { kind: 'campaign', id: SEND_ID };
const testRef: SendRef = { kind: 'transactional', id: TEST_SEND_ID };

// Minimal emailSends row — only the fields the reducers read. Cast through the
// Doc type; the reducers never touch the convex `_creationTime`/system fields.
function campaignSend(overrides: Partial<EmailSendDoc> = {}): EmailSendDoc {
	return {
		_id: SEND_ID,
		_creationTime: 0,
		campaignId: CAMPAIGN_ID,
		contactId: CONTACT_ID,
		contactEmail: 'jane@example.com',
		status: 'queued',
		...overrides,
	} as unknown as EmailSendDoc;
}

function testSend(overrides: Partial<TransactionalSendDoc> = {}): TransactionalSendDoc {
	return {
		_id: TEST_SEND_ID,
		_creationTime: 0,
		kind: 'test',
		email: 'member@example.com',
		contactId: CONTACT_ID,
		status: 'sent',
		...overrides,
	} as unknown as TransactionalSendDoc;
}

describe('durable test Send effect isolation', () => {
	it('keeps lifecycle evidence but strips analytics, reputation, webhooks, activity, and suppression', () => {
		const send = testSend();
		const contact = {
			_id: CONTACT_ID,
			_creationTime: 0,
			email: 'member@example.com',
			softBounceCount: 4,
		} as unknown as Doc<'contacts'>;
		const results = [
			reduceSent(
				testSend({ status: 'queued' }),
				{ to: 'sent', at: 1, providerMessageId: 'pm-test' },
				testRef,
				'example.org'
			),
			reduceOpened(send, { to: 'opened', at: 2 }, testRef),
			reduceClicked(send, { to: 'clicked', at: 3, url: 'https://example.org' }, testRef),
			reduceBounced(
				send,
				{ to: 'bounced', at: 4, bounceType: 'hard' },
				testRef,
				'member@example.com',
				'example.org',
				contact
			),
			reduceComplained(
				send,
				{ to: 'complained', at: 5 },
				testRef,
				'member@example.com',
				'example.org'
			),
		];

		for (const result of results) {
			const isolated = withoutTestSendEffects(send, testRef, result);
			expect(isolated.patch).not.toEqual({});
			expect(isolated.effects).toEqual([]);
		}

		const delivery = withoutTestSendEffects(
			send,
			testRef,
			reduceDeliveryObservation(send, 6, testRef, 'example.org', contact)
		);
		expect(delivery.patch).toEqual({ deliveredAt: 6 });
		expect(delivery.effects).toEqual([]);
	});
});

describe('legalEdgesFor', () => {
	it('queued may only advance to sent/failed/cancelled', () => {
		const edges = legalEdgesFor(campaignSend({ status: 'queued' }));
		expect([...edges].sort()).toEqual(['cancelled', 'failed', 'sent']);
	});

	it('a cancelled send counts as cancelled only, and nothing follows it', () => {
		const result = reduceCancelled(campaignSend(), { to: 'cancelled', at: 5 });
		expect(result.patch).toEqual({ status: 'cancelled', cancelledAt: 5 });
		expect(result.effects).toEqual([{ kind: 'campaign_stats_cancelled', campaignId: CAMPAIGN_ID }]);
		expect(legalEdgesFor(campaignSend({ status: 'cancelled' })).size).toBe(0);
	});

	it('a HARD-bounced row is terminal (no legal outgoing edges)', () => {
		const edges = legalEdgesFor(campaignSend({ status: 'bounced', bounceType: 'hard' }));
		expect(edges.size).toBe(0);
	});

	it('a SOFT-bounced row is NON-terminal — it may harden or draw a complaint', () => {
		const edges = legalEdgesFor(campaignSend({ status: 'bounced', bounceType: 'soft' }));
		expect([...edges].sort()).toEqual(['bounced', 'complained']);
	});
});

describe('reduceSent', () => {
	it('queued → sent: patches status + provider id and emits the send effects', () => {
		const result = reduceSent(
			campaignSend({ status: 'queued' }),
			{ to: 'sent', at: 1000, providerMessageId: 'pm-1' },
			campaignRef,
			'org.example'
		);
		expect(result.applied).toBe('transitioned');
		expect(result.from).toBe('queued');
		expect(result.to).toBe('sent');
		expect(result.patch).toMatchObject({
			status: 'sent',
			sentAt: 1000,
			providerMessageId: 'pm-1',
		});
		const kinds = result.effects.map((e) => e.kind);
		expect(kinds).toContain('campaign_stats_sent');
		expect(kinds).toContain('daily_stats_bump');
		expect(kinds).toContain('reputation_update');
		expect(kinds).toContain('customer_webhook');
	});

	it('re-firing sent on an already-sent row is a duplicate no-op (no effects)', () => {
		const result = reduceSent(
			campaignSend({ status: 'sent' }),
			{ to: 'sent', at: 2000, providerMessageId: 'pm-2' },
			campaignRef,
			'org.example'
		);
		expect(result.applied).toBe('duplicate');
		expect(result.patch).toEqual({});
		expect(result.effects).toEqual([]);
	});

	it('counts MTA queue acceptance as sent only, never as delivered volume', () => {
		const result = reduceSent(
			campaignSend({ status: 'queued' }),
			{ to: 'sent', at: 1000, providerMessageId: 'pm-mta', providerType: 'mta' },
			campaignRef,
			'org.example'
		);
		const reputationEvents = result.effects.filter((effect) => effect.kind === 'reputation_update');
		expect(reputationEvents).toEqual([
			{
				kind: 'reputation_update',
				eventType: 'send',
				domain: 'org.example',
				stream: 'marketing',
			},
		]);
		expect(result.patch['status']).toBe('sent');
	});
});

describe('reduceFailed', () => {
	it('records the error and emits the campaign_stats_failed effect', () => {
		const result = reduceFailed(
			campaignSend({ status: 'queued' }),
			{ to: 'failed', at: 3000, errorMessage: 'nope', errorCode: '5.1.1' },
			campaignRef
		);
		expect(result.applied).toBe('transitioned');
		expect(result.patch).toMatchObject({
			status: 'failed',
			errorMessage: 'nope',
			errorCode: '5.1.1',
		});
		expect(result.effects.map((e) => e.kind)).toContain('campaign_stats_failed');
	});

	// The MTA ambiguous-drop `failed` webhook event relies on this: a terminal
	// `failed` transition must NEVER suppress the recipient (no blocklist insert) —
	// the receiver may have accepted the message and the address is likely valid.
	it('never suppresses the recipient (no blocklist_insert effect)', () => {
		const result = reduceFailed(
			campaignSend({ status: 'queued' }),
			{
				to: 'failed',
				at: 3000,
				errorMessage: 'ambiguous post-DATA drop',
				errorCode: 'ambiguous_post_data',
			},
			campaignRef
		);
		expect(result.effects.some((e) => e.kind === 'blocklist_insert')).toBe(false);
	});
});

// The customer webhook payloads a reducer's effects put on the wire, built by
// the same registry modules the fanout uses.
function webhookPayloads(effects: ReadonlyArray<Effect>) {
	return effects.flatMap((effect) => {
		if (effect.kind !== 'customer_webhook') return [];
		const module = WEBHOOK_EVENT_REGISTRY[effect.spec.literal];
		const build = module.build as (input: unknown) => Record<string, unknown>;
		return [{ event: effect.spec.literal, data: build(effect.spec.input) }];
	});
}

describe('a transactional send names itself on every email event', () => {
	const API_SEND_ID = 'api-send-1' as Id<'transactionalSends'>;
	const TEMPLATE_ID = 'template-1' as Id<'transactionalEmails'>;
	const apiRef: SendRef = { kind: 'transactional', id: API_SEND_ID };
	const apiSend = (overrides: Partial<TransactionalSendDoc> = {}) =>
		({
			_id: API_SEND_ID,
			_creationTime: 0,
			kind: 'transactional',
			transactionalEmailId: TEMPLATE_ID,
			email: 'ada@example.com',
			status: 'queued',
			...overrides,
		}) as unknown as TransactionalSendDoc;
	const identity = { sendId: API_SEND_ID, templateId: TEMPLATE_ID, campaignId: null };

	it('a failed send emits one email.failed with its id, code and message', () => {
		const result = reduceFailed(
			apiSend(),
			{
				to: 'failed',
				at: 3000,
				errorMessage: 'The mail server could not be reached',
				errorCode: 'MTA_UNREACHABLE',
			},
			apiRef
		);
		expect(webhookPayloads(result.effects)).toEqual([
			{
				event: 'email.failed',
				data: {
					email: 'ada@example.com',
					...identity,
					errorCode: 'MTA_UNREACHABLE',
					message: 'The mail server could not be reached',
					timestamp: new Date(3000).toISOString(),
				},
			},
		]);
	});

	it('a failure re-reported on a failed send emits nothing', () => {
		const result = reduceFailed(
			apiSend({ status: 'failed' }),
			{ to: 'failed', at: 4000, errorMessage: 'again', errorCode: 'WORKPOOL_FAILED' },
			apiRef
		);
		expect(webhookPayloads(result.effects)).toEqual([]);
	});

	it('every other email event carries the same send id', () => {
		const effects = [
			...reduceSent(
				apiSend(),
				{ to: 'sent', at: 1, providerMessageId: 'pm' },
				apiRef,
				'org.example'
			).effects,
			...reduceDeliveryObservation(apiSend({ status: 'sent' }), 2, apiRef, 'org.example', null)
				.effects,
			...reduceOpened(
				apiSend({ status: 'delivered', sentAt: 1 }),
				{ to: 'opened', at: 7_200_000 },
				apiRef
			).effects,
			...reduceClicked(
				apiSend({ status: 'opened', sentAt: 1 }),
				{ to: 'clicked', at: 7_300_000, url: 'https://example.org/a' },
				apiRef
			).effects,
			...reduceBounced(
				apiSend({ status: 'sent' }),
				{ to: 'bounced', at: 5, bounceType: 'soft' },
				apiRef,
				'ada@example.com',
				'org.example',
				null
			).effects,
			...reduceComplained(
				apiSend({ status: 'delivered' }),
				{ to: 'complained', at: 6 },
				apiRef,
				'ada@example.com',
				'org.example'
			).effects,
		];
		const payloads = webhookPayloads(effects);
		expect(payloads.map((p) => p.event).sort()).toEqual([
			'email.bounced',
			'email.clicked',
			'email.complained',
			'email.delivered',
			'email.opened',
			'email.sent',
		]);
		for (const payload of payloads) {
			expect(payload.data, payload.event).toMatchObject(identity);
		}
	});

	it('email.sent keeps the template id under transactionalEmailId', () => {
		const result = reduceSent(
			apiSend(),
			{ to: 'sent', at: 1, providerMessageId: 'pm' },
			apiRef,
			'org.example'
		);
		expect(webhookPayloads(result.effects)[0]?.data).toMatchObject({
			sendId: API_SEND_ID,
			templateId: TEMPLATE_ID,
			transactionalEmailId: TEMPLATE_ID,
		});
	});

	it('a campaign send names its campaign and no send id', () => {
		const result = reduceFailed(
			campaignSend({ status: 'queued' }),
			{ to: 'failed', at: 3000, errorMessage: 'nope', errorCode: 'MTA_UNREACHABLE' },
			campaignRef
		);
		expect(webhookPayloads(result.effects)).toEqual([
			{
				event: 'email.failed',
				data: expect.objectContaining({
					sendId: null,
					campaignId: CAMPAIGN_ID,
					templateId: null,
					errorCode: 'MTA_UNREACHABLE',
				}),
			},
		]);
	});

	it.each(['RECIPIENT_SUPPRESSED', 'RECIPIENT_UNSUBSCRIBED', 'CONTACT_DELETED'])(
		'a campaign recipient skipped at dispatch (%s) is recorded as failed but emits no email.failed',
		(errorCode) => {
			const result = reduceFailed(
				campaignSend({ status: 'queued' }),
				{ to: 'failed', at: 3000, errorMessage: 'skipped', errorCode },
				campaignRef
			);
			expect(webhookPayloads(result.effects)).toEqual([]);
			expect(result.patch).toMatchObject({ status: 'failed', errorCode });
			expect(result.effects.map((e) => e.kind)).toContain('campaign_stats_failed');
		}
	);

	it('an automation send skipped at dispatch emits no email.failed either', () => {
		const result = reduceFailed(
			apiSend({ kind: 'automation', transactionalEmailId: undefined }),
			{ to: 'failed', at: 3000, errorMessage: 'skipped', errorCode: 'RECIPIENT_SUPPRESSED' },
			apiRef
		);
		expect(webhookPayloads(result.effects)).toEqual([]);
	});

	it('an automation email withdrawn at dispatch because its automation was paused emits no email.failed', () => {
		const result = reduceFailed(
			apiSend({ kind: 'automation', transactionalEmailId: undefined }),
			{ to: 'failed', at: 3000, errorMessage: 'withdrawn', errorCode: 'AUTOMATION_PAUSED' },
			apiRef
		);
		expect(webhookPayloads(result.effects)).toEqual([]);
		expect(result.patch).toMatchObject({ status: 'failed', errorCode: 'AUTOMATION_PAUSED' });
	});

	it('an API send skipped at dispatch still emits one email.failed for its caller', () => {
		const result = reduceFailed(
			apiSend(),
			{ to: 'failed', at: 3000, errorMessage: 'skipped', errorCode: 'RECIPIENT_SUPPRESSED' },
			apiRef
		);
		expect(webhookPayloads(result.effects)).toEqual([
			{
				event: 'email.failed',
				data: expect.objectContaining({ sendId: API_SEND_ID, errorCode: 'RECIPIENT_SUPPRESSED' }),
			},
		]);
	});

	it('an automation send carries no send id, since no API returned one', () => {
		const result = reduceSent(
			apiSend({ kind: 'automation', transactionalEmailId: undefined }),
			{ to: 'sent', at: 1, providerMessageId: 'pm' },
			apiRef,
			'org.example'
		);
		expect(webhookPayloads(result.effects)[0]?.data).toMatchObject({
			sendId: null,
			templateId: null,
			campaignId: null,
		});
	});
});

describe('reduceBounced', () => {
	const recipient = {
		_id: CONTACT_ID,
		_creationTime: 0,
		email: 'jane@example.com',
		softBounceCount: 4,
	} as unknown as Doc<'contacts'>;

	it('a hard bounce blocklists the address and is terminal', () => {
		const result = reduceBounced(
			campaignSend({ status: 'sent' }),
			{ to: 'bounced', at: 4000, bounceType: 'hard' },
			campaignRef,
			'jane@example.com',
			'org.example',
			null
		);
		expect(result.applied).toBe('transitioned');
		expect(result.patch).toMatchObject({ status: 'bounced', bounceType: 'hard' });
		const block = result.effects.find((e) => e.kind === 'blocklist_insert');
		expect(block).toMatchObject({ reason: 'bounced', bounceType: 'hard' });
	});

	it('the Nth soft bounce that reaches the threshold escalates to the blocklist', () => {
		// softBounceCount 4 → 5 hits SOFT_BOUNCE_SUPPRESSION_THRESHOLD.
		const result = reduceBounced(
			campaignSend({ status: 'sent' }),
			{ to: 'bounced', at: 5000, bounceType: 'soft' },
			campaignRef,
			'jane@example.com',
			'org.example',
			recipient
		);
		const counter = result.effects.find((e) => e.kind === 'contact_soft_bounce_count');
		expect(counter).toMatchObject({ count: 5 });
		const block = result.effects.find((e) => e.kind === 'blocklist_insert');
		expect(block).toMatchObject({ reason: 'bounced', bounceType: 'soft' });
	});

	it('a hard bounce caused by our sending identity ends the send but blocklists no one', () => {
		const result = reduceBounced(
			campaignSend({ status: 'sent' }),
			{ to: 'bounced', at: 4000, bounceType: 'hard', bounceCause: 'sender' },
			campaignRef,
			'jane@example.com',
			'org.example',
			recipient
		);
		expect(result.applied).toBe('transitioned');
		expect(result.patch).toMatchObject({ status: 'bounced', bounceType: 'hard' });
		expect(result.effects.map((e) => e.kind)).not.toContain('blocklist_insert');
		expect(result.effects.map((e) => e.kind)).not.toContain('contact_soft_bounce_count');
		// The send still ends as a hard bounce; the reputation counters are told
		// that the address was not at fault.
		expect(result.effects.find((e) => e.kind === 'campaign_stats_bounced')).toMatchObject({
			isHard: true,
		});
		expect(result.effects.find((e) => e.kind === 'campaign_stats_bounced')).not.toHaveProperty(
			'isAddressRefusal'
		);
		expect(result.effects.find((e) => e.kind === 'reputation_update')).toMatchObject({
			eventType: 'hard_bounce',
			isSenderRefusal: true,
		});
		expect(result.effects.find((e) => e.kind === 'customer_webhook')).toMatchObject({
			spec: { literal: 'email.bounced', input: { bounceType: 'hard' } },
		});
	});

	it('a soft bounce caused by our sending identity does not move the soft-bounce counter', () => {
		// softBounceCount 4 would reach the threshold on a recipient soft bounce.
		const result = reduceBounced(
			campaignSend({ status: 'sent' }),
			{ to: 'bounced', at: 5000, bounceType: 'soft', bounceCause: 'sender' },
			campaignRef,
			'jane@example.com',
			'org.example',
			recipient
		);
		expect(result.applied).toBe('transitioned');
		expect(result.effects.map((e) => e.kind)).not.toContain('contact_soft_bounce_count');
		expect(result.effects.map((e) => e.kind)).not.toContain('blocklist_insert');
	});

	it('a hard bounce the recipient caused still blocklists', () => {
		const result = reduceBounced(
			campaignSend({ status: 'sent' }),
			{ to: 'bounced', at: 4000, bounceType: 'hard', bounceCause: 'recipient' },
			campaignRef,
			'jane@example.com',
			'org.example',
			null
		);
		expect(result.effects.find((e) => e.kind === 'blocklist_insert')).toMatchObject({
			reason: 'bounced',
			bounceType: 'hard',
		});
		// It counts toward the line at which the campaign pauses itself.
		expect(result.effects.find((e) => e.kind === 'campaign_stats_bounced')).toMatchObject({
			isAddressRefusal: true,
		});
	});

	it.each([
		['sender', 'sender'],
		['recipient', 'recipient'],
		// The lifecycle treats an unclassified bounce as the recipient's, and
		// the webhook reports it so: the row stores what both acted on.
		[undefined, 'recipient'],
	] as const)('stores a bounce classified %s as caused by the %s', (bounceCause, stored) => {
		const result = reduceBounced(
			campaignSend({ status: 'sent' }),
			{ to: 'bounced', at: 4000, bounceType: 'hard', bounceCause, bounceMessage: '550 5.7.1' },
			campaignRef,
			'jane@example.com',
			'org.example',
			null
		);
		expect(result.patch).toMatchObject({ bounceCause: stored, errorMessage: '550 5.7.1' });
		expect(result.effects.find((e) => e.kind === 'customer_webhook')).toMatchObject({
			spec: { input: { cause: stored } },
		});
	});

	it('a duplicate hard bounce on an already-hard-bounced row is a no-op', () => {
		const result = reduceBounced(
			campaignSend({ status: 'bounced', bounceType: 'hard' }),
			{ to: 'bounced', at: 6000, bounceType: 'hard' },
			campaignRef,
			'jane@example.com',
			'org.example',
			null
		);
		expect(result.applied).toBe('duplicate');
		expect(result.effects).toEqual([]);
	});

	it('reclassifies a soft campaign bounce as hard without adding another total bounce', () => {
		const result = reduceBounced(
			campaignSend({ status: 'bounced', bounceType: 'soft' }),
			{ to: 'bounced', at: 7000, bounceType: 'hard' },
			campaignRef,
			'jane@example.com',
			'org.example',
			null
		);

		expect(result.effects.find((effect) => effect.kind === 'campaign_stats_bounced')).toMatchObject(
			{
				isHard: true,
				previousBounceType: 'soft',
			}
		);
	});
});

describe('reduceOpened — automated opens', () => {
	const SENT_AT = 1_000_000;

	it('counts an Apple proxy fetch apart: no status move, no open effects', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceOpened(
			send,
			{ to: 'opened', at: SENT_AT + 60_000, agent: 'apple_proxy' },
			campaignRef
		);

		expect(result.applied).toBe('recorded');
		expect(result.patch).toEqual({
			automatedOpenCount: 1,
			automatedOpenedAt: SENT_AT + 60_000,
		});
		expect(result.effects).toEqual([
			{ kind: 'campaign_stats_automated_opened', campaignId: CAMPAIGN_ID },
		]);
	});

	it('bumps the campaign counter only on the first automated open', () => {
		const send = campaignSend({
			status: 'delivered',
			sentAt: SENT_AT,
			automatedOpenedAt: SENT_AT + 60_000,
			automatedOpenCount: 1,
		});
		const result = reduceOpened(
			send,
			{ to: 'opened', at: SENT_AT + 120_000, agent: 'scanner' },
			campaignRef
		);

		expect(result.patch).toEqual({ automatedOpenCount: 2 });
		expect(result.effects).toEqual([]);
	});

	it('treats a client fetch inside the prefetch window as automated', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceOpened(
			send,
			{ to: 'opened', at: SENT_AT + 1_000, agent: 'client' },
			campaignRef
		);

		expect(result.patch['openedAt']).toBeUndefined();
		expect(result.patch['automatedOpenedAt']).toBe(SENT_AT + 1_000);
	});

	it('still records the first reader open after an automated one', () => {
		const send = campaignSend({
			status: 'delivered',
			sentAt: SENT_AT,
			automatedOpenedAt: SENT_AT + 60_000,
			automatedOpenCount: 1,
		});
		const at = SENT_AT + 3_600_000;
		const result = reduceOpened(send, { to: 'opened', at, agent: 'client' }, campaignRef);

		expect(result.applied).toBe('transitioned');
		expect(result.patch).toEqual({ openCount: 1, status: 'opened', openedAt: at });
		expect(result.effects.map((e) => e.kind)).toEqual([
			'campaign_stats_opened',
			// A reader engagement also teaches the contact's send-time profile.
			'send_time_engagement',
			'daily_stats_bump',
			'transport_outcome',
			'customer_webhook',
			// The reader open becomes the contact's `email_opened` activity.
			'contact_activity',
		]);
	});

	it('keeps counting a provider-reported open (no agent) as a reader open', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceOpened(send, { to: 'opened', at: SENT_AT + 1 }, campaignRef);

		expect(result.patch['openedAt']).toBe(SENT_AT + 1);
		expect(result.patch['automatedOpenedAt']).toBeUndefined();
	});
});

describe('reduceClicked — automated clicks', () => {
	const SENT_AT = 1_000_000;
	const URL_A = 'https://example.com/a';
	const URL_B = 'https://example.com/b';

	it('counts a scanner click apart: no status move, no link entry, no webhook', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const at = SENT_AT + 60_000;
		const result = reduceClicked(
			send,
			{ to: 'clicked', at, url: URL_A, agent: 'scanner' },
			campaignRef
		);

		expect(result.applied).toBe('recorded');
		expect(result.patch).toEqual({ automatedClickCount: 1, automatedClickedAt: at });
		expect(result.effects).toEqual([
			{ kind: 'campaign_stats_automated_clicked', campaignId: CAMPAIGN_ID },
		]);
	});

	it('bumps the campaign counter only on the first automated click', () => {
		const send = campaignSend({
			status: 'delivered',
			sentAt: SENT_AT,
			automatedClickedAt: SENT_AT + 60_000,
			automatedClickCount: 1,
		});
		const result = reduceClicked(
			send,
			{ to: 'clicked', at: SENT_AT + 61_000, url: URL_B, agent: 'scanner' },
			campaignRef
		);

		expect(result.patch).toEqual({ automatedClickCount: 2 });
		expect(result.effects).toEqual([]);
	});

	it('treats a browser click inside the prefetch window as automated', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceClicked(
			send,
			{ to: 'clicked', at: SENT_AT + 1_000, url: URL_A, agent: 'client' },
			campaignRef
		);

		expect(result.patch['clickedAt']).toBeUndefined();
		expect(result.patch['clickedLinks']).toBeUndefined();
		expect(result.patch['automatedClickedAt']).toBe(SENT_AT + 1_000);
	});

	it('treats a second link in the same second as automated', () => {
		const first = SENT_AT + 3_600_000;
		const send = campaignSend({
			status: 'clicked',
			sentAt: SENT_AT,
			clickedAt: first,
			clickedLinks: [{ url: URL_A, clickedAt: first }],
		});
		const result = reduceClicked(
			send,
			{ to: 'clicked', at: first + 300, url: URL_B, agent: 'client' },
			campaignRef
		);

		expect(result.patch).toEqual({ automatedClickCount: 1, automatedClickedAt: first + 300 });
	});

	it('still records the first reader click after an automated one', () => {
		const send = campaignSend({
			status: 'delivered',
			sentAt: SENT_AT,
			automatedClickedAt: SENT_AT + 1_000,
			automatedClickCount: 3,
		});
		const at = SENT_AT + 3_600_000;
		const result = reduceClicked(
			send,
			{ to: 'clicked', at, url: URL_A, agent: 'client' },
			campaignRef
		);

		expect(result.applied).toBe('transitioned');
		expect(result.patch).toEqual({
			clickedLinks: [{ url: URL_A, clickedAt: at }],
			status: 'clicked',
			clickedAt: at,
		});
		expect(result.effects.map((e) => e.kind)).toEqual([
			'campaign_stats_clicked',
			// A reader engagement also teaches the contact's send-time profile.
			'send_time_engagement',
			'daily_stats_bump',
			'transport_outcome',
			// The reader click becomes the contact's `email_clicked` activity.
			'contact_activity',
			'customer_webhook',
		]);
	});

	it('keeps counting a provider-reported click (no agent) as a reader click', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceClicked(send, { to: 'clicked', at: SENT_AT + 1, url: URL_A }, campaignRef);

		expect(result.patch['clickedAt']).toBe(SENT_AT + 1);
		expect(result.patch['automatedClickedAt']).toBeUndefined();
	});
});

describe('reader opens and clicks become contact activities', () => {
	const SENT_AT = 1_000_000;
	const READER_AT = SENT_AT + 3_600_000;
	const activitiesOf = (effects: ReadonlyArray<{ kind: string }>) =>
		effects.filter((e) => e.kind === 'contact_activity');

	it('emits email_opened with the campaign and subject on the first reader open', () => {
		const send = campaignSend({
			status: 'delivered',
			sentAt: SENT_AT,
			personalizedSubject: 'Hello Jane',
		});
		const result = reduceOpened(
			send,
			{ to: 'opened', at: READER_AT, agent: 'client' },
			campaignRef
		);

		expect(activitiesOf(result.effects)).toEqual([
			{
				kind: 'contact_activity',
				literal: 'email_opened',
				contactId: CONTACT_ID,
				metadata: { campaignId: CAMPAIGN_ID, emailSubject: 'Hello Jane' },
				occurredAt: READER_AT,
			},
		]);
	});

	it.each(['apple_proxy', 'scanner'] as const)(
		'emits nothing for an automated (%s) open',
		(agent) => {
			const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
			const result = reduceOpened(send, { to: 'opened', at: READER_AT, agent }, campaignRef);

			expect(activitiesOf(result.effects)).toEqual([]);
		}
	);

	it('emits nothing for a client fetch inside the prefetch window', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceOpened(
			send,
			{ to: 'opened', at: SENT_AT + 1_000, agent: 'client' },
			campaignRef
		);

		expect(activitiesOf(result.effects)).toEqual([]);
	});

	it('emits nothing when the same email is opened again', () => {
		const send = campaignSend({
			status: 'opened',
			sentAt: SENT_AT,
			openedAt: READER_AT,
			openCount: 1,
		});
		const result = reduceOpened(
			send,
			{ to: 'opened', at: READER_AT + 60_000, agent: 'client' },
			campaignRef
		);

		expect(result.patch).toEqual({ openCount: 2 });
		expect(activitiesOf(result.effects)).toEqual([]);
	});

	it('emits email_clicked with the link on the first reader click, not on later ones', () => {
		const url = 'https://example.com/pricing';
		const send = campaignSend({ status: 'opened', sentAt: SENT_AT, openedAt: READER_AT });
		const first = reduceClicked(
			send,
			{ to: 'clicked', at: READER_AT + 5_000, url, agent: 'client' },
			campaignRef
		);

		expect(activitiesOf(first.effects)).toEqual([
			{
				kind: 'contact_activity',
				literal: 'email_clicked',
				contactId: CONTACT_ID,
				metadata: { campaignId: CAMPAIGN_ID, linkUrl: url },
				occurredAt: READER_AT + 5_000,
			},
		]);

		const again = reduceClicked(
			campaignSend({
				status: 'clicked',
				sentAt: SENT_AT,
				clickedAt: READER_AT + 5_000,
				clickedLinks: [{ url, clickedAt: READER_AT + 5_000 }],
			}),
			{ to: 'clicked', at: READER_AT + 60_000, url: 'https://example.com/other', agent: 'client' },
			campaignRef
		);
		expect(activitiesOf(again.effects)).toEqual([]);
	});

	it('emits nothing for a scanner click', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT });
		const result = reduceClicked(
			send,
			{ to: 'clicked', at: READER_AT, url: 'https://example.com/a', agent: 'scanner' },
			campaignRef
		);

		expect(activitiesOf(result.effects)).toEqual([]);
	});

	it('emits email_opened for a transactional send with its subject and no campaign', () => {
		const ref: SendRef = { kind: 'transactional', id: TEST_SEND_ID };
		const send = testSend({
			kind: 'transactional',
			status: 'delivered',
			sentAt: SENT_AT,
			subject: 'Your receipt',
		} as Partial<TransactionalSendDoc>);
		const result = reduceOpened(send, { to: 'opened', at: READER_AT, agent: 'client' }, ref);

		expect(activitiesOf(result.effects)).toEqual([
			{
				kind: 'contact_activity',
				literal: 'email_opened',
				contactId: CONTACT_ID,
				metadata: { emailSubject: 'Your receipt' },
				occurredAt: READER_AT,
			},
		]);
	});

	it('emits nothing for a send without a contact', () => {
		const send = campaignSend({ status: 'delivered', sentAt: SENT_AT, contactId: undefined });
		const result = reduceOpened(
			send,
			{ to: 'opened', at: READER_AT, agent: 'client' },
			campaignRef
		);

		expect(activitiesOf(result.effects)).toEqual([]);
	});
});

// A bounced or complained row keeps its status on a reader open or
// click, so the first-open / first-click marker has to be written anyway, or
// every later open would count as the first one again.
describe('reader opens and clicks on a bounced or complained send', () => {
	const SENT_AT = 1_000_000;
	const FIRST_AT = SENT_AT + 3_600_000;
	const AGAIN_AT = FIRST_AT + 60_000;
	const FIRST_OPEN_EFFECTS = [
		'campaign_stats_opened',
		'send_time_engagement',
		'daily_stats_bump',
		'transport_outcome',
		'customer_webhook',
		'contact_activity',
	];
	const FIRST_CLICK_EFFECTS = [
		'campaign_stats_clicked',
		'send_time_engagement',
		'daily_stats_bump',
		'transport_outcome',
		'contact_activity',
		// `email.clicked` goes out on every click, each with its own url.
		'customer_webhook',
	];
	const kindsOf = (effects: ReadonlyArray<{ kind: string }>) => effects.map((e) => e.kind);
	// A complained row records the engagement but feeds nothing back into the
	// contact: no activity row (engagement score, `hasOpened` / `hasClicked`)
	// and no send-time profile update.
	const CONTACT_EFFECTS = new Set(['send_time_engagement', 'contact_activity']);
	const ROWS = [
		{ label: 'hard-bounced', row: { status: 'bounced', bounceType: 'hard' }, isComplaint: false },
		{ label: 'soft-bounced', row: { status: 'bounced', bounceType: 'soft' }, isComplaint: false },
		{ label: 'complained', row: { status: 'complained' }, isComplaint: true },
	] as const;
	const expectedKinds = (kinds: string[], isComplaint: boolean) =>
		isComplaint ? kinds.filter((kind) => !CONTACT_EFFECTS.has(kind)) : kinds;

	it.each(ROWS)('counts only the first reader open on a $label send', ({ row, isComplaint }) => {
		const send = campaignSend({ ...row, sentAt: SENT_AT });
		const open = { to: 'opened', at: FIRST_AT, agent: 'client' } as const;
		const first = reduceOpened(send, open, campaignRef);

		expect(first.applied).toBe('recorded');
		expect(first.patch).toEqual({ openCount: 1, openedAt: FIRST_AT });
		expect(kindsOf(first.effects)).toEqual(expectedKinds(FIRST_OPEN_EFFECTS, isComplaint));

		const reopened = { ...send, ...first.patch } as EmailSendDoc;
		const again = reduceOpened(reopened, { ...open, at: AGAIN_AT }, campaignRef);

		expect(again.applied).toBe('recorded');
		expect(again.patch).toEqual({ openCount: 2 });
		expect(again.effects).toEqual([]);
	});

	it.each(ROWS)('counts only the first reader click on a $label send', ({ row, isComplaint }) => {
		const send = campaignSend({ ...row, sentAt: SENT_AT });
		const click = {
			to: 'clicked',
			at: FIRST_AT,
			url: 'https://example.com/a',
			agent: 'client',
		} as const;
		const first = reduceClicked(send, click, campaignRef);

		expect(first.applied).toBe('recorded');
		expect(first.patch).toEqual({
			clickedLinks: [{ url: 'https://example.com/a', clickedAt: FIRST_AT }],
			clickedAt: FIRST_AT,
		});
		expect(kindsOf(first.effects)).toEqual(expectedKinds(FIRST_CLICK_EFFECTS, isComplaint));

		const reclicked = { ...send, ...first.patch } as EmailSendDoc;
		const again = reduceClicked(
			reclicked,
			{ ...click, at: AGAIN_AT, url: 'https://example.com/b' },
			campaignRef
		);

		expect(again.applied).toBe('recorded');
		expect(again.patch).toEqual({
			clickedLinks: [
				{ url: 'https://example.com/a', clickedAt: FIRST_AT },
				{ url: 'https://example.com/b', clickedAt: AGAIN_AT },
			],
		});
		expect(kindsOf(again.effects)).toEqual(['customer_webhook']);
	});

	it('does not count an open again on a row opened before the marker was written', () => {
		// A terminal row that took a reader open without `openedAt` carries the
		// earlier open in `openCount` alone.
		const send = campaignSend({ status: 'bounced', bounceType: 'soft', openCount: 2 });
		const result = reduceOpened(send, { to: 'opened', at: AGAIN_AT, agent: 'client' }, campaignRef);

		expect(result.patch).toEqual({ openCount: 3 });
		expect(result.effects).toEqual([]);
	});

	it('does not count a click again on a row clicked before the marker was written', () => {
		const send = campaignSend({
			status: 'complained',
			clickedLinks: [{ url: 'https://example.com/a', clickedAt: FIRST_AT }],
		});
		const result = reduceClicked(
			send,
			{ to: 'clicked', at: AGAIN_AT, url: 'https://example.com/b', agent: 'client' },
			campaignRef
		);

		expect(result.patch['clickedAt']).toBeUndefined();
		expect(kindsOf(result.effects)).toEqual(['customer_webhook']);
	});
});

// An open or click on a bounced or complained row is delivery evidence,
// but not authenticated evidence, so it must not clear the counter that
// escalates repeated soft bounces into a suppression.
describe('reduceDeliveryObservation for engagement after feedback', () => {
	const contact = {
		_id: CONTACT_ID,
		_creationTime: 0,
		email: 'jane@example.com',
		softBounceCount: 3,
	} as unknown as Doc<'contacts'>;
	const softBounced = campaignSend({
		status: 'bounced',
		bounceType: 'soft',
		bouncedAt: 500,
		sentAt: 100,
	});
	const kindsOf = (effects: ReadonlyArray<{ kind: string }>) => effects.map((e) => e.kind);

	it('keeps the soft-bounce counter when asked to', () => {
		const result = reduceDeliveryObservation(
			softBounced,
			1000,
			campaignRef,
			'example.org',
			contact,
			{
				keepsSoftBounceCount: true,
			}
		);

		expect(result.isNewObservation).toBe(true);
		expect(result.patch).toEqual({ deliveredAt: 1000 });
		expect(kindsOf(result.effects)).not.toContain('contact_soft_bounce_count');
		expect(kindsOf(result.effects)).toContain('campaign_stats_delivered');
	});

	it('still clears it for other delivery evidence stamped after the bounce', () => {
		const result = reduceDeliveryObservation(
			softBounced,
			1000,
			campaignRef,
			'example.org',
			contact
		);

		expect(result.effects).toContainEqual({
			kind: 'contact_soft_bounce_count',
			contactId: CONTACT_ID,
			count: 0,
		});
	});
});
