import { describe, it, expect, vi } from 'vitest';
import { mtaAdapter } from '../mta';

describe('mtaAdapter.parseEvent', () => {
	it('parses a confirmed IPv6 readiness regression into a persistent incident event', () => {
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'ip.readiness_regressed',
					eventId: 'ipv6-readiness-v1:spf:2001:db8::10:7',
					ip: '2001:db8::10',
					readinessCheck: 'spf',
					readinessReason: 'missing-ip6-mechanism',
					eligibilityGeneration: 7,
					message: 'IPv6 SPF regressed',
					timestamp: 1_700_000_000_000,
				})
			)
		).toEqual({
			kind: 'internal.ip_readiness_regressed',
			eventId: 'ipv6-readiness-v1:spf:2001:db8::10:7',
			ip: '2001:db8::10',
			readinessCheck: 'spf',
			readinessReason: 'missing-ip6-mechanism',
			eligibilityGeneration: 7,
			observedAt: 1_700_000_000_000,
			message: 'IPv6 SPF regressed',
		});
	});

	it('parses an authenticated accepted-job routing re-entry with the same Send/idempotency', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'routing.reentry',
				messageId: 'send_campaign-1',
				message: 'breaker generation changed',
				routingReentryToken: 'rr1.authenticated-token',
				workAttemptId: 'work-attempt-1',
				routingReentryReason: 'circuit_breaker_changed',
				routingReentry: {
					envelopeInput: { kind: 'campaign', to: 'person@example.com' },
					retryState: {
						attempt: 1,
						startedAt: 1700000000000,
						idempotencyKey: 'send_campaign-1',
					},
				},
				timestamp: 1700000000000,
			})
		);
		expect(event).toMatchObject({
			kind: 'internal.routing_reentry',
			providerMessageId: 'send_campaign-1',
			token: 'rr1.authenticated-token',
			workAttemptId: 'work-attempt-1',
			reason: 'circuit_breaker_changed',
			retryState: { attempt: 1, idempotencyKey: 'send_campaign-1' },
		});
	});

	it('round-trips the reconciliation fields the callback digest was issued over', () => {
		// `issueSnapshot` digests the whole retryState. An acceptance-unknown
		// dispatch adds `workAttemptId` + `acceptanceReconciliation`, so dropping
		// them here would make every reconciliation re-entry a permanent
		// `binding_mismatch` and leave the Send queued forever.
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'routing.reentry',
				messageId: 'send_campaign-1',
				routingReentryToken: 'rr2.authenticated-token',
				workAttemptId: 'work-attempt-2',
				routingReentryReason: 'warming_capacity_changed',
				routingReentry: {
					envelopeInput: { kind: 'campaign', to: 'person@example.com' },
					retryState: {
						attempt: 2,
						startedAt: 1700000000000,
						idempotencyKey: 'send_campaign-1',
						workAttemptId: 'work-attempt-1',
						acceptanceReconciliation: true,
					},
				},
				timestamp: 1700000000000,
			})
		);
		expect(event).toMatchObject({
			kind: 'internal.routing_reentry',
			retryState: {
				attempt: 2,
				startedAt: 1700000000000,
				idempotencyKey: 'send_campaign-1',
				workAttemptId: 'work-attempt-1',
				acceptanceReconciliation: true,
			},
		});
	});

	it('omits absent reconciliation fields rather than materializing them', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'routing.reentry',
				messageId: 'send_campaign-1',
				routingReentryToken: 'rr2.authenticated-token',
				workAttemptId: 'work-attempt-2',
				routingReentryReason: 'warming_capacity_changed',
				routingReentry: {
					envelopeInput: { kind: 'campaign', to: 'person@example.com' },
					retryState: {
						attempt: 1,
						startedAt: 1700000000000,
						idempotencyKey: 'send_campaign-1',
					},
				},
				timestamp: 1700000000000,
			})
		);
		expect(
			Object.keys((event as { retryState: Record<string, unknown> }).retryState).sort()
		).toEqual(['attempt', 'idempotencyKey', 'startedAt']);
	});

	it.each([
		{ workAttemptId: 42 },
		{ workAttemptId: '' },
		{ workAttemptId: 'w'.repeat(129) },
		{ acceptanceReconciliation: 'yes' },
	])('rejects a routing re-entry with an invalid reconciliation field (%j)', (overrides) => {
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'routing.reentry',
					messageId: 'send_campaign-1',
					routingReentryToken: 'rr2.authenticated-token',
					workAttemptId: 'work-attempt-2',
					routingReentryReason: 'warming_capacity_changed',
					routingReentry: {
						envelopeInput: { kind: 'campaign', to: 'person@example.com' },
						retryState: {
							attempt: 1,
							startedAt: 1700000000000,
							idempotencyKey: 'send_campaign-1',
							...overrides,
						},
					},
					timestamp: 1700000000000,
				})
			)
		).toBeNull();
	});

	it('rejects a routing re-entry whose retry key does not match the accepted message', () => {
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'routing.reentry',
					messageId: 'send-1',
					routingReentryToken: 'rr1.authenticated-token',
					workAttemptId: 'work-attempt-1',
					routingReentryReason: 'routing_lease_stale',
					routingReentry: {
						envelopeInput: { kind: 'transactional' },
						retryState: { attempt: 1, startedAt: 1, idempotencyKey: 'send-other' },
					},
					timestamp: 1,
				})
			)
		).toBeNull();
	});

	it('parses bounced with hard classification', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'bounced',
				messageId: 'msg_1',
				bounceType: 'hard',
				message: 'user unknown',
				deliveryDomain: 'production',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'email.bounced',
			providerMessageId: 'msg_1',
			at: 1700000000000,
			bounceType: 'hard',
			bounceMessage: 'user unknown',
			providerType: 'mta',
			deliveryDomain: 'production',
		});
	});

	it('carries a bounce caused by our sending identity as a typed cause', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'bounced',
				messageId: 'msg_1',
				bounceType: 'hard',
				bounceCause: 'sender',
				message: '550 5.7.1 blocked using Spamhaus',
				timestamp: 1700000000000,
			})
		);
		expect(event).toMatchObject({
			kind: 'email.bounced',
			bounceType: 'hard',
			bounceCause: 'sender',
		});
	});

	it('leaves the cause off a bounce that names none', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'bounced',
				messageId: 'msg_1',
				bounceType: 'hard',
				timestamp: 1700000000000,
			})
		);
		expect(event).not.toHaveProperty('bounceCause');
	});

	it('rejects a bounce with a cause outside the vocabulary', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'bounced',
				messageId: 'msg_1',
				bounceType: 'hard',
				bounceCause: 'nobody',
				timestamp: 1700000000000,
			})
		);
		expect(event).toBeNull();
	});

	it('defaults bounced to soft when bounceType absent', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'bounced',
				messageId: 'msg_1',
				timestamp: 1700000000000,
			})
		);
		expect(event).toMatchObject({ bounceType: 'soft' });
	});

	it('returns null for bounced without messageId', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({ event: 'bounced', timestamp: 1700000000000 })
		);
		expect(event).toBeNull();
	});

	// Fix 2 (P2): the MTA post-DATA ambiguous drop emits a terminal, NON-bounce
	// `failed` event so the send row leaves "sending". It maps to `email.failed`
	// (NOT `email.bounced`), which the dispatcher transitions to the `failed`
	// status WITHOUT recipient suppression.
	it('parses failed into a terminal email.failed (never email.bounced)', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'failed',
				messageId: 'msg_amb',
				message: 'Ambiguous post-DATA drop: connection reset',
				severity: 'warning',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'email.failed',
			providerMessageId: 'msg_amb',
			at: 1700000000000,
			errorMessage: 'Ambiguous post-DATA drop: connection reset',
			errorCode: 'ambiguous_post_data',
			providerType: 'mta',
		});
		expect(event?.kind).not.toBe('email.bounced');
	});

	it.each(['bounced', 'failed'])('keeps the recipient a %s event names', (event) => {
		const payload = {
			event,
			messageId: `pb-smtp-k17abc-${'0a'.repeat(32)}`,
			recipient: 'pia@example.net',
			timestamp: 1700000000000,
		};
		expect(mtaAdapter.parseEvent(JSON.stringify(payload))).toMatchObject({
			kind: `email.${event}`,
			recipient: 'pia@example.net',
		});
	});

	it('parses a mailed unsubscribe into the message it names', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'unsubscribed',
				eventId: `unsubscribe:${'a'.repeat(64)}`,
				messageId: 'send_abc',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'internal.mailed_unsubscribe',
			providerMessageId: 'send_abc',
			at: 1700000000000,
		});
	});

	it('defaults the failed errorMessage when the message is absent', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({ event: 'failed', messageId: 'msg_amb', timestamp: 1700000000000 })
		);
		expect(event).toMatchObject({
			kind: 'email.failed',
			errorMessage: 'Delivery failed (ambiguous post-DATA drop)',
			errorCode: 'ambiguous_post_data',
		});
	});

	it.each(['CONTENT_SCREENED', 'RECIPIENT_SUPPRESSED'])(
		'preserves the bounded MTA terminal error code %s',
		(errorCode) => {
			const event = mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'failed',
					messageId: 'msg_drop',
					errorCode,
					timestamp: 1700000000000,
				})
			);
			expect(event).toMatchObject({ kind: 'email.failed', errorCode });
		}
	);

	it('does not accept an unbounded terminal error code', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'failed',
				messageId: 'msg_drop',
				errorCode: 'x'.repeat(129),
				timestamp: 1700000000000,
			})
		);
		expect(event).toBeNull();
	});

	it('returns null for failed without messageId', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({ event: 'failed', timestamp: 1700000000000 })
		);
		expect(event).toBeNull();
	});

	it('parses complained with authenticated member-test provenance', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'complained',
				messageId: 'msg_2',
				deliveryDomain: 'member_test',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'email.complained',
			providerMessageId: 'msg_2',
			at: 1700000000000,
			providerType: 'mta',
			deliveryDomain: 'member_test',
		});
	});

	// PR-13: Gmail-style FBL redacts the original Message-ID but still names the
	// recipient (RFC 5965 §3.2). The complaint must survive as a recipient-only
	// event so the dispatcher can suppress by email.
	it('parses complained with only a recipient (no Message-ID)', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'complained',
				recipient: 'victim@example.com',
				deliveryDomain: 'member_test',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'email.complained',
			recipient: 'victim@example.com',
			at: 1700000000000,
			providerType: 'mta',
			deliveryDomain: 'member_test',
		});
	});

	it('attributes by Message-ID and carries the recipient when both are present', () => {
		// The dispatcher reads the address only when the id matches no send.
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'complained',
				messageId: 'msg_2',
				recipient: 'victim@example.com',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'email.complained',
			providerMessageId: 'msg_2',
			at: 1700000000000,
			providerType: 'mta',
			recipient: 'victim@example.com',
		});
	});

	it('returns null for complained with neither Message-ID nor recipient', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({ event: 'complained', timestamp: 1700000000000 })
		);
		expect(event).toBeNull();
	});

	it('parses sent (Postbox-prefixed routed by dispatcher, not here)', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'sent',
				messageId: 'pb-123',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'email.delivered',
			providerMessageId: 'pb-123',
			at: 1700000000000,
			providerType: 'mta',
		});
	});

	it('preserves Phase-2 Gmail provider identity and primary sending domain', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'sent',
				messageId: 'send_123',
				organizationId: 'org-a',
				recipient: 'user@workspace.example',
				destinationProvider: 'gmail',
				primarySendingDomain: 'example.co.uk',
				timestamp: 1700000000000,
			})
		);
		expect(event).toMatchObject({
			kind: 'email.delivered',
			organizationId: 'org-a',
			recipient: 'user@workspace.example',
			destinationProvider: 'gmail',
			primarySendingDomain: 'example.co.uk',
		});
	});

	it('parses inbound.received via the inbound adapter registry', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'inbound.received',
				organizationId: 'org-1',
				timestamp: 1700000000000,
				inboundPayload: {
					from: 'sender@example.com',
					to: 'recipient@owlat.app',
					subject: 'Hi',
					textBody: 'hello',
					headers: { Date: 'Mon, 14 Nov 2023' },
					messageId: '<unique@example.com>',
					attachments: [],
				},
			})
		);
		expect(event?.kind).toBe('inbound.received');
		if (event?.kind === 'inbound.received') {
			expect(event.mail.from).toBe('sender@example.com');
			expect(event.mail.subject).toBe('Hi');
			expect(event.mail.messageId).toBe('<unique@example.com>');
		}
	});

	it('parses circuit_breaker', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'org.circuit_breaker',
				organizationId: 'org-1',
				message: 'high bounce rate',
				bounceRate: 0.125,
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'internal.circuit_breaker_tripped',
			message: 'high bounce rate',
			bounceRate: 0.125,
			at: 1700000000000,
		});
	});

	it('parses campaign.complaint_rate (not ignored) carrying campaignId + rate', () => {
		const event = mtaAdapter.parseEvent(
			JSON.stringify({
				event: 'campaign.complaint_rate',
				eventId: `effect:v1:${'a'.repeat(64)}`,
				campaignId: 'jh71d9k2m3n4p5q6r7s8t9v0w1x2y3z4',
				complaintRate: 0.004,
				message: 'Campaign complaint rate 0.40% exceeded 0.3% threshold (4/1000)',
				severity: 'critical',
				timestamp: 1700000000000,
			})
		);
		expect(event).toEqual({
			kind: 'internal.campaign_complaint_rate',
			eventId: `effect:v1:${'a'.repeat(64)}`,
			message: 'Campaign complaint rate 0.40% exceeded 0.3% threshold (4/1000)',
			campaignId: 'jh71d9k2m3n4p5q6r7s8t9v0w1x2y3z4',
			complaintRate: 0.004,
			at: 1700000000000,
		});
	});

	it.each([
		{ eventId: undefined },
		{ eventId: 'short' },
		{ eventId: 'x'.repeat(161) },
		{ campaignId: undefined },
		{ campaignId: ['not-a-string'] },
		{ campaignId: 'short' },
		{ message: undefined },
		{ message: 42 },
		{ message: 'x'.repeat(513) },
		{ complaintRate: undefined },
		{ complaintRate: 'not-a-number' },
		{ complaintRate: Number.NaN },
		{ complaintRate: -0.01 },
		{ complaintRate: 1.01 },
		{ timestamp: Number.POSITIVE_INFINITY },
	])('rejects a malformed bounded campaign alert: %j', (override) => {
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'campaign.complaint_rate',
					eventId: `effect:v1:${'a'.repeat(64)}`,
					campaignId: 'jh71d9k2m3n4p5q6r7s8t9v0w1x2y3z4',
					complaintRate: 0.004,
					message: 'Campaign complaint rate exceeded',
					timestamp: 1700000000000,
					...override,
				})
			)
		).toBeNull();
	});

	it('rejects a valid event discriminator whose event-specific required field is absent', () => {
		expect(
			mtaAdapter.parseEvent(JSON.stringify({ event: 'sent', timestamp: 1700000000000 }))
		).toBeNull();
	});

	it.each([
		['ip.blocklisted', 'blocklisted'],
		['ip.delisted', 'delisted'],
		['ip.warming_complete', 'warming_complete'],
		['all_ips_blocked', 'all_blocked'],
	] as const)('parses %s → subkind=%s', (event, subkind) => {
		const parsed = mtaAdapter.parseEvent(
			JSON.stringify({
				event,
				ip: '10.0.0.1',
				severity: 'warning',
				message: 'Deliverability state changed',
				timestamp: 1700000000000,
			})
		);
		expect(parsed).toMatchObject({
			kind: 'internal.ip_event',
			subkind,
			ip: '10.0.0.1',
			severity: 'warning',
		});
	});

	it('parses contract-shaped Google Postmaster spam-rate telemetry', () => {
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'postmaster.stats',
					domain: 'example.com',
					date: '2026-07-20',
					userReportedSpamRatio: 0.001,
					timestamp: 1700000000000,
				})
			)
		).toEqual({
			kind: 'internal.postmaster_stats',
			domain: 'example.com',
			date: '2026-07-20',
			userReportedSpamRatio: 0.001,
			fetchedAt: 1700000000000,
		});
	});

	it('parses and withholds raw audit for the Postmaster authorization protocol', async () => {
		const rawBody = JSON.stringify({
			event: 'postmaster.authorize_domain',
			domain: 'example.com',
			timestamp: 1700000000000,
		});
		expect(mtaAdapter.shouldStoreRawPayload?.(rawBody)).toBe(false);
		expect(mtaAdapter.parseEvent(rawBody)).toEqual({
			kind: 'internal.postmaster_authorize_domain',
			domain: 'example.com',
		});
		const response = mtaAdapter.successResponse!(mtaAdapter.parseEvent(rawBody)!, {
			authorized: false,
		});
		expect(await response.json()).toEqual({
			success: true,
			kind: 'internal.postmaster_authorize_domain',
			disposition: 'ignored_unowned',
			retained: false,
		});
	});

	it('keeps normal MTA events in raw audit while withholding Postmaster stats', () => {
		expect(
			mtaAdapter.shouldStoreRawPayload?.(
				JSON.stringify({ event: 'postmaster.stats', domain: 'private.example' })
			)
		).toBe(false);
		expect(
			mtaAdapter.shouldStoreRawPayload?.(
				JSON.stringify({ event: 'sent', messageId: 'message-1', timestamp: 1 })
			)
		).toBe(true);
	});

	it('drops missing or invalid Google Postmaster spam rates', () => {
		const base = {
			event: 'postmaster.stats',
			domain: 'example.com',
			date: '2026-07-20',
			timestamp: 1700000000000,
		};
		expect(mtaAdapter.parseEvent(JSON.stringify(base))).toBeNull();
		expect(
			mtaAdapter.parseEvent(JSON.stringify({ ...base, userReportedSpamRatio: '0.001' }))
		).toBeNull();
		expect(
			mtaAdapter.parseEvent(JSON.stringify({ ...base, userReportedSpamRatio: 1.1 }))
		).toBeNull();
	});

	it.each(['pending', 'activated', 'cancelled'] as const)(
		'parses dkim.rotated (phase=%s)',
		(phase) => {
			const event = mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'dkim.rotated',
					domain: 'rotate.com',
					selector: 's2',
					dnsRecord: 'v=DKIM1; k=rsa; p=NEWKEY',
					phase,
					timestamp: 1700000000000,
				})
			);
			expect(event).toEqual({
				kind: 'internal.dkim_rotated',
				domain: 'rotate.com',
				selector: 's2',
				dnsRecord: 'v=DKIM1; k=rsa; p=NEWKEY',
				phase,
			});
		}
	);

	it('returns null for dkim.rotated missing required fields', () => {
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'dkim.rotated',
					selector: 's2',
					dnsRecord: 'v=DKIM1; k=rsa; p=NEWKEY',
					phase: 'pending',
					timestamp: 1700000000000,
				})
			)
		).toBeNull();
		expect(
			mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'dkim.rotated',
					domain: 'rotate.com',
					selector: 's2',
					dnsRecord: 'v=DKIM1; k=rsa; p=NEWKEY',
					phase: 'bogus',
					timestamp: 1700000000000,
				})
			)
		).toBeNull();
	});

	it('rejects unknown event types observably, never as a silent success', () => {
		// The pipeline 200-acks an empty parse (`{ignored:true}`) and the MTA
		// outbox retires the event — no DLQ behind this path. The ingress-guard
		// rejection must therefore leave a trace naming the discriminator.
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const event = mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'something.weird',
					timestamp: 1700000000000,
				})
			);
			expect(event).toBeNull();
			expect(warn).toHaveBeenCalledOnce();
			expect(String(warn.mock.calls[0]?.[0])).toContain('something.weird');
		} finally {
			warn.mockRestore();
		}
	});

	it('never leaks a rejected payload body into the rejection trace', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(
				mtaAdapter.parseEvent(
					JSON.stringify({
						event: 'postmaster.stats',
						domain: 'private.example',
						timestamp: Number.NaN,
					})
				)
			).toBeNull();
			expect(warn).toHaveBeenCalledOnce();
			expect(String(warn.mock.calls[0]?.[0])).not.toContain('private.example');
		} finally {
			warn.mockRestore();
		}
	});

	it('maps inbound.mailbox.received to the explicit ignore entry with a trace', () => {
		// The kind is IN the wire union but is served by /webhooks/mta-mailbox
		// (mail/webhookHttp.ts) — the registry entry exists only to keep the table
		// total, and an event of this kind arriving here is a routing bug.
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const event = mtaAdapter.parseEvent(
				JSON.stringify({
					event: 'inbound.mailbox.received',
					organizationId: 'org-1',
					mailboxPayload: { deliveryId: 'delivery-1' },
					timestamp: 1700000000000,
				})
			);
			expect(event).toBeNull();
			expect(warn).toHaveBeenCalledOnce();
			expect(String(warn.mock.calls[0]?.[0])).toContain('/webhooks/mta-mailbox');
		} finally {
			warn.mockRestore();
		}
	});
});

describe('mtaAdapter routing re-entry acknowledgement', () => {
	const routingEvent = {
		kind: 'internal.routing_reentry' as const,
		providerMessageId: 'send_1',
		token: 'rr2.token',
		workAttemptId: 'work-1',
		envelopeInput: {
			kind: 'transactional' as const,
			emailPurpose: 'transactional' as const,
			to: 'person@example.com',
			from: 'sender@example.org',
			template: { subject: 'Hello', htmlContent: '<p>Hello</p>' },
		},
		retryState: { attempt: 1, startedAt: 1, idempotencyKey: 'send_1' },
		reason: 'circuit_breaker_changed' as const,
	};

	it.each([
		'invalid_token',
		'binding_mismatch',
		'message_mismatch',
		'expired',
		'snapshot_not_found',
	])('returns non-2xx for unsafe disposition %s', (disposition) => {
		const response = mtaAdapter.successResponse?.(routingEvent, { disposition });
		expect(response?.status).toBe(409);
	});

	it.each(['enqueued', 'duplicate', 'terminal', 'deadline_expired', 'retry_exhausted'])(
		'acknowledges disposition %s only after the Send has a safe successor state',
		(disposition) => {
			const response = mtaAdapter.successResponse?.(routingEvent, { disposition });
			expect(response?.status).toBe(200);
		}
	);

	it.each([undefined, {}, { disposition: 'future_unhandled_disposition' }])(
		'fails closed on an invalid mutation result: %j',
		(dispatchResult) => {
			const response = mtaAdapter.successResponse?.(routingEvent, dispatchResult);
			expect(response?.status).toBe(500);
		}
	);
});
