import { GOVERNED_MTA_MAX_MESSAGE_AGE_MS } from '@owlat/shared';
import { describe, expect, it } from 'vitest';
import { sendStageOf } from '../sendStage';

const NOW = 1_800_000_000_000;

describe('sendStageOf', () => {
	it.each([
		[{ status: 'queued' }, 'preparing'],
		// The provider is bound before the hand-over, so it says nothing by itself.
		[{ status: 'queued', providerType: 'mta' }, 'preparing'],
		[{ status: 'queued', waiting: { reason: 'mta_unreachable', since: NOW } }, 'waiting'],
		[{ status: 'queued', waiting: { reason: 'routing', since: NOW } }, 'waiting'],
		[{ status: 'queued', waiting: { reason: 'confirmation', since: NOW } }, 'awaiting_feedback'],
		[{ status: 'queued', providerType: 'mta', providerMessageId: 'm1' }, 'at_own_server'],
		[{ status: 'queued', providerType: 'ses', providerMessageId: 'm1' }, 'awaiting_feedback'],
		[{ status: 'sent' }, 'sent'],
		[{ status: 'delivered' }, 'delivered'],
		[{ status: 'opened' }, 'delivered'],
		[{ status: 'clicked' }, 'delivered'],
		[{ status: 'complained' }, 'delivered'],
		[{ status: 'bounced' }, 'bounced'],
		[{ status: 'failed' }, 'failed'],
		[{ status: 'cancelled' }, 'cancelled'],
	] as const)('%o is %s', (send, stage) => {
		expect(sendStageOf(send).stage).toBe(stage);
	});

	it('says what a waiting email waits for and when it is given up', () => {
		expect(
			sendStageOf({
				status: 'queued',
				firstAttemptAt: NOW,
				waiting: {
					reason: 'relay_refused',
					since: NOW,
					nextAttemptAt: NOW + 5,
					providerType: 'ses',
				},
			})
		).toEqual({
			stage: 'waiting',
			providerType: null,
			fallbackReason: null,
			waiting: { reason: 'relay_refused', since: NOW, nextAttemptAt: NOW + 5, providerType: 'ses' },
			deadlineAt: NOW + GOVERNED_MTA_MAX_MESSAGE_AGE_MS,
		});
	});

	it('names the fallback that carried an email, and no deadline once it left', () => {
		expect(
			sendStageOf({
				status: 'sent',
				firstAttemptAt: NOW,
				providerType: 'resend',
				fallbackReason: 'warmup_overflow',
			})
		).toMatchObject({
			providerType: 'resend',
			fallbackReason: 'warmup_overflow',
			waiting: null,
			deadlineAt: null,
		});
	});
});
