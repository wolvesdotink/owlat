import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderSystemEmail } from '../../lib/systemEmailRender';
import {
	REGRESSION_EMAIL_RETRY_DELAYS_MS,
	deliverRegressionEmailHandler,
	loadDeliverabilityAlertAdminRecipients,
	regressionEmailRetryDelay,
	type RegressionEmailDependencies,
} from '../checklistAlerts';
import type { SystemMailAttemptOutcome } from '../../lib/systemMailOutcome';
import { EmailErrorCode } from '../../lib/sendProviders';
import { isEmailOnAffectedTransport } from '../checklistAlertChannelLedger';

function acceptedMail(): SystemMailAttemptOutcome {
	return {
		status: 'accepted',
		provider: 'mta',
		providerMessageId: 'message-id',
		latencyMs: 1,
		attempts: 1,
	};
}

function failedMail(
	provider: 'mta' | 'resend' | 'ses',
	errorCode: EmailErrorCode,
	retryDisposition: 'safe_to_retry' | 'terminal'
): SystemMailAttemptOutcome {
	return {
		status: 'failed',
		provider,
		errorCode,
		errorMessage: 'send failed',
		retryDisposition,
	};
}

describe('deliverability regression email retry policy', () => {
	beforeEach(() => {
		vi.stubEnv('DEFAULT_FROM_DOMAIN', 'mail.example.test');
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('loads every owner and admin in an organization at the 50-member limit', async () => {
		const members = Array.from({ length: 50 }, (_, index) => ({
			userId: `user-${index.toString().padStart(2, '0')}`,
			role: index < 25 ? 'owner' : 'admin',
		}));
		const runQuery = vi.fn(async (_query, args: Record<string, unknown>) => {
			if (args['model'] === 'member') {
				const where = args['where'] as Array<{ field: string; value: string }>;
				const role = where.find((condition) => condition.field === 'role')?.value;
				return { page: members.filter((member) => member.role === role) };
			}
			const where = args['where'] as Array<{ field: string; value: string }>;
			const userId = where.find((condition) => condition.field === '_id')?.value;
			return { email: `${userId}@example.test` };
		});

		await expect(
			loadDeliverabilityAlertAdminRecipients({ runQuery } as never, 'org')
		).resolves.toEqual(
			members.map(({ userId }) => ({
				userId,
				email: `${userId}@example.test`,
			}))
		);
		expect(runQuery).toHaveBeenCalledTimes(52);
		expect(runQuery).toHaveBeenNthCalledWith(
			1,
			expect.anything(),
			expect.objectContaining({
				paginationOpts: { cursor: null, numItems: 50 },
			})
		);
		expect(runQuery).toHaveBeenNthCalledWith(
			2,
			expect.anything(),
			expect.objectContaining({
				paginationOpts: { cursor: null, numItems: 50 },
			})
		);
	});

	it('uses bounded backoff before declaring transient delivery failure unavailable', () => {
		expect(REGRESSION_EMAIL_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000]);
		expect(regressionEmailRetryDelay(0)).toBe(60_000);
		expect(regressionEmailRetryDelay(1)).toBe(300_000);
		expect(regressionEmailRetryDelay(2)).toBe(900_000);
		expect(regressionEmailRetryDelay(3)).toBeNull();
		expect(regressionEmailRetryDelay(100)).toBeNull();
	});

	function harness(options?: {
		recipients?: Array<{ userId: string; email?: string }>;
		claims?: Array<{ userId: string; email: string; attemptCount: number }>;
		preparedState?: 'pending' | 'sent' | 'unavailable';
		completion?: { state: 'pending' | 'sent' | 'unavailable'; retryScheduled: boolean };
		sendEmail?: RegressionEmailDependencies['sendEmail'];
		boundaryFailureRetryDisposition?: RegressionEmailDependencies['boundaryFailureRetryDisposition'];
		locales?: Record<string, string>;
	}) {
		const runQuery = vi.fn(async (): Promise<{ emailDirectoryAttemptCount?: number } | null> => ({
			emailDirectoryAttemptCount: 0,
		}));
		const runMutation = vi
			.fn()
			.mockResolvedValueOnce({
				message: 'PTR regressed <unsafe>',
				claims: options?.claims ?? [],
				state: options?.preparedState ?? 'unavailable',
			})
			.mockResolvedValueOnce(options?.completion ?? { state: 'sent', retryScheduled: false });
		const ctx = { runQuery, runMutation } as never;
		const dependencies: RegressionEmailDependencies = {
			loadRecipients: vi.fn(async () => options?.recipients ?? []),
			loadLocales: vi.fn(async () => new Map(Object.entries(options?.locales ?? {}))),
			sendEmail: options?.sendEmail ?? vi.fn(async () => acceptedMail()),
			boundaryFailureRetryDisposition:
				options?.boundaryFailureRetryDisposition ?? vi.fn((): 'terminal' => 'terminal'),
			now: vi.fn(() => 10_000),
			randomId: vi.fn(() => 'attempt-token'),
		};
		return { ctx, dependencies, runQuery, runMutation };
	}

	it('sends from the configured system sender', async () => {
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
			claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
		});
		await deliverRegressionEmailHandler(
			test.ctx,
			{ organizationId: 'org', identity: 'incident' },
			test.dependencies
		);
		expect(vi.mocked(test.dependencies.sendEmail).mock.calls[0]?.[1]).toMatchObject({
			from: 'Owlat <noreply@mail.example.test>',
		});
	});

	it('names the channels that do not travel through the mail server', async () => {
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
			claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
		});
		await deliverRegressionEmailHandler(
			test.ctx,
			{ organizationId: 'org', identity: 'incident' },
			test.dependencies
		);
		const { html } = renderSystemEmail(
			vi.mocked(test.dependencies.sendEmail).mock.calls[0]![1].content
		);
		expect(html).toContain('also shows this alert in the app');
		expect(html).toContain('push notification');
	});

	it('writes each admin the email in the language they chose', async () => {
		const test = harness({
			recipients: [
				{ userId: 'user-de', email: 'de@example.test' },
				{ userId: 'user-en', email: 'en@example.test' },
			],
			claims: [
				{ userId: 'user-de', email: 'de@example.test', attemptCount: 1 },
				{ userId: 'user-en', email: 'en@example.test', attemptCount: 1 },
			],
			locales: { 'user-de': 'de' },
		});
		await deliverRegressionEmailHandler(
			test.ctx,
			{ organizationId: 'org', identity: 'incident' },
			test.dependencies
		);
		const byRecipient = Object.fromEntries(
			vi.mocked(test.dependencies.sendEmail).mock.calls.map(([, payload]) => [payload.to, payload])
		);
		expect(byRecipient['de@example.test']).toMatchObject({
			subject: 'Owlat: Zustellbarkeit verschlechtert',
		});
		const { html } = renderSystemEmail(byRecipient['de@example.test']!.content);
		expect(html).toContain('lang="de"');
		expect(html).toContain('Zustellbarkeitsprüfung');
		// The check's own message is quoted as recorded, escaped.
		expect(html).toContain('PTR regressed &lt;unsafe&gt;');
		expect(byRecipient['en@example.test']).toMatchObject({
			subject: 'Owlat deliverability regression detected',
		});
	});

	it('mails in English when the language lookup fails', async () => {
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
			claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
		});
		test.dependencies.loadLocales = vi.fn(async () => {
			throw new Error('query failed');
		});
		await deliverRegressionEmailHandler(
			test.ctx,
			{ organizationId: 'org', identity: 'incident' },
			test.dependencies
		);
		expect(vi.mocked(test.dependencies.sendEmail).mock.calls[0]?.[1].subject).toBe(
			'Owlat deliverability regression detected'
		);
	});

	it('records a terminal failure, and sends nothing, when no sender is configured', async () => {
		vi.stubEnv('DEFAULT_FROM_DOMAIN', '');
		vi.stubEnv('DEFAULT_FROM_EMAIL', '');
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
			claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
			completion: { state: 'unavailable', retryScheduled: false },
		});

		await expect(
			deliverRegressionEmailHandler(
				test.ctx,
				{ organizationId: 'org', identity: 'incident' },
				test.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'delivery_failed' });
		expect(test.dependencies.sendEmail).not.toHaveBeenCalled();
		expect(test.runMutation).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ results: [{ userId: 'user-1', isSuccess: false }] })
		);
	});

	it('records no eligible administrator as unavailable without sending', async () => {
		const test = harness();
		await expect(
			deliverRegressionEmailHandler(
				test.ctx,
				{ organizationId: 'org', identity: 'incident' },
				test.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'no_admin_recipient' });
		expect(test.dependencies.sendEmail).not.toHaveBeenCalled();
		expect(test.runMutation).toHaveBeenCalledTimes(1);
	});

	it('uses stable user identity and binds transport idempotency to the current address', async () => {
		const first = harness({
			recipients: [{ userId: 'user-1', email: 'old@example.test' }],
			claims: [{ userId: 'user-1', email: 'old@example.test', attemptCount: 1 }],
		});
		await deliverRegressionEmailHandler(
			first.ctx,
			{ organizationId: 'org', identity: 'incident' },
			first.dependencies
		);
		const firstPayload = vi.mocked(first.dependencies.sendEmail).mock.calls[0]?.[1];

		const second = harness({
			recipients: [{ userId: 'user-1', email: 'new@example.test' }],
			claims: [{ userId: 'user-1', email: 'new@example.test', attemptCount: 2 }],
		});
		await deliverRegressionEmailHandler(
			second.ctx,
			{ organizationId: 'org', identity: 'incident' },
			second.dependencies
		);
		const secondPayload = vi.mocked(second.dependencies.sendEmail).mock.calls[0]?.[1];

		expect(firstPayload).toMatchObject({ to: 'old@example.test' });
		expect(secondPayload).toMatchObject({ to: 'new@example.test' });
		expect(secondPayload?.idempotencyKey).not.toBe(firstPayload?.idempotencyKey);
		expect(renderSystemEmail(firstPayload!.content).html).toContain('&lt;unsafe&gt;');
	});

	it('persists partial results and retries only the failed stable user id', async () => {
		const sendEmail = vi.fn(async (_ctx, payload: { to: string }) => {
			if (payload.to === 'failed@example.test') {
				return failedMail('mta', EmailErrorCode.SERVER_ERROR, 'safe_to_retry');
			}
			return acceptedMail();
		});
		const test = harness({
			recipients: [
				{ userId: 'sent-user', email: 'sent@example.test' },
				{ userId: 'failed-user', email: 'failed@example.test' },
			],
			claims: [
				{ userId: 'sent-user', email: 'sent@example.test', attemptCount: 1 },
				{ userId: 'failed-user', email: 'failed@example.test', attemptCount: 1 },
			],
			completion: { state: 'pending', retryScheduled: true },
			sendEmail,
		});

		await expect(
			deliverRegressionEmailHandler(
				test.ctx,
				{ organizationId: 'org', identity: 'incident' },
				test.dependencies
			)
		).resolves.toEqual({ sent: true, reason: 'retry_scheduled' });
		expect(test.runMutation).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				attemptToken: 'attempt-token',
				results: [
					{ userId: 'sent-user', isSuccess: true },
					{ userId: 'failed-user', isSuccess: false, retryAt: 70_000 },
				],
			})
		);
	});

	it('does not retry an ambiguous SES outcome that could already have delivered', async () => {
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
			claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
			completion: { state: 'unavailable', retryScheduled: false },
			sendEmail: vi.fn(async () => failedMail('ses', EmailErrorCode.AMBIGUOUS_TIMEOUT, 'terminal')),
		});

		await expect(
			deliverRegressionEmailHandler(
				test.ctx,
				{ organizationId: 'org', identity: 'incident' },
				test.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'delivery_failed' });
		expect(test.runMutation).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				results: [{ userId: 'user-1', isSuccess: false }],
			})
		);
	});

	it('retries a typed SES server rejection known to occur before acceptance', async () => {
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
			claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
			completion: { state: 'pending', retryScheduled: true },
			sendEmail: vi.fn(async () => failedMail('ses', EmailErrorCode.SERVER_ERROR, 'safe_to_retry')),
		});

		await expect(
			deliverRegressionEmailHandler(
				test.ctx,
				{ organizationId: 'org', identity: 'incident' },
				test.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'retry_scheduled' });
		expect(test.runMutation).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				results: [{ userId: 'user-1', isSuccess: false, retryAt: 70_000 }],
			})
		);
	});

	it('does not retry a permanent recipient rejection', async () => {
		const test = harness({
			recipients: [{ userId: 'user-1', email: 'invalid@example.test' }],
			claims: [{ userId: 'user-1', email: 'invalid@example.test', attemptCount: 1 }],
			completion: { state: 'unavailable', retryScheduled: false },
			sendEmail: vi.fn(async () => failedMail('mta', EmailErrorCode.INVALID_RECIPIENT, 'terminal')),
		});

		await deliverRegressionEmailHandler(
			test.ctx,
			{ organizationId: 'org', identity: 'incident' },
			test.dependencies
		);
		expect(test.runMutation).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				results: [{ userId: 'user-1', isSuccess: false }],
			})
		);
	});

	it.each([
		{ provider: 'mta', disposition: 'safe_to_retry' as const, isRetried: true },
		{ provider: 'resend', disposition: 'safe_to_retry' as const, isRetried: true },
		{ provider: 'ses', disposition: 'terminal' as const, isRetried: false },
		{ provider: 'plugin', disposition: 'terminal' as const, isRetried: false },
	])(
		'classifies a generic $provider action-boundary failure without parsing its message',
		async ({ disposition, isRetried }) => {
			const test = harness({
				recipients: [{ userId: 'user-1', email: 'admin@example.test' }],
				claims: [{ userId: 'user-1', email: 'admin@example.test', attemptCount: 1 }],
				completion: isRetried
					? { state: 'pending', retryScheduled: true }
					: { state: 'unavailable', retryScheduled: false },
				sendEmail: vi.fn(async () => {
					throw new Error('generic action boundary failure');
				}),
				boundaryFailureRetryDisposition: vi.fn(() => disposition),
			});

			await expect(
				deliverRegressionEmailHandler(
					test.ctx,
					{ organizationId: 'org', identity: 'incident' },
					test.dependencies
				)
			).resolves.toMatchObject(
				isRetried ? { reason: 'retry_scheduled' } : { reason: 'delivery_failed' }
			);
			expect(test.runMutation).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({
					results: [
						{
							userId: 'user-1',
							isSuccess: false,
							...(isRetried ? { retryAt: 70_000 } : {}),
						},
					],
				})
			);
		}
	);

	it('durably schedules recipient-directory retries and stops at the bound', async () => {
		const retrying = harness();
		retrying.dependencies.loadRecipients = vi.fn(async () => {
			throw new Error('directory unavailable');
		});
		retrying.runMutation.mockReset().mockResolvedValue({
			state: 'pending',
			retryScheduled: true,
		});
		await expect(
			deliverRegressionEmailHandler(
				retrying.ctx,
				{ organizationId: 'org', identity: 'incident' },
				retrying.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'retry_scheduled' });
		expect(retrying.runMutation).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ retryAt: 70_000 })
		);

		const exhausted = harness();
		exhausted.runQuery.mockResolvedValue({ emailDirectoryAttemptCount: 3 });
		exhausted.dependencies.loadRecipients = retrying.dependencies.loadRecipients;
		exhausted.runMutation.mockReset().mockResolvedValue({
			state: 'unavailable',
			retryScheduled: false,
		});
		await expect(
			deliverRegressionEmailHandler(
				exhausted.ctx,
				{ organizationId: 'org', identity: 'incident' },
				exhausted.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'delivery_failed' });
		expect(exhausted.runMutation).toHaveBeenCalledWith(
			expect.anything(),
			expect.not.objectContaining({ retryAt: expect.anything() })
		);
	});

	it('cancels immediately after the alert resolves', async () => {
		const test = harness();
		test.runQuery.mockResolvedValue(null);
		await expect(
			deliverRegressionEmailHandler(
				test.ctx,
				{ organizationId: 'org', identity: 'incident' },
				test.dependencies
			)
		).resolves.toEqual({ sent: false, reason: 'not_pending' });
		expect(test.dependencies.loadRecipients).not.toHaveBeenCalled();
		expect(test.runMutation).not.toHaveBeenCalled();
	});
});

describe('an alert about the transport its own email uses', () => {
	it('is a blocking server check while system mail goes out over the built-in MTA', () => {
		expect(isEmailOnAffectedTransport('deployment.port25', 'mta')).toBe(true);
		expect(isEmailOnAffectedTransport('deployment.dnsbl', 'mta')).toBe(true);
		expect(isEmailOnAffectedTransport('deployment.ptr', 'mta')).toBe(true);
	});

	it('is not a recommendation, a domain check, or any check under another provider', () => {
		expect(isEmailOnAffectedTransport('deployment.relay', 'mta')).toBe(false);
		expect(isEmailOnAffectedTransport('domain.dkim', 'mta')).toBe(false);
		expect(isEmailOnAffectedTransport('deployment.port25', 'ses')).toBe(false);
		expect(isEmailOnAffectedTransport('deployment.port25', 'resend')).toBe(false);
	});
});
