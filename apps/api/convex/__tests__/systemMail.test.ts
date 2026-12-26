import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionCtx } from '../_generated/server';
import { attemptSystemEmail } from '../maintenance/systemMail';
import { EmailErrorCode } from '../lib/sendProviders';
import { paragraphsEmail } from '../lib/systemEmails';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe('system mail attempt outcomes', () => {
	it('marks an SES readiness-check failure as safely retryable before dispatch', async () => {
		vi.stubEnv('EMAIL_PROVIDER', 'ses');
		const ctx = {
			runQuery: vi.fn(async () => {
				throw new Error('readiness service unavailable');
			}),
		} as unknown as ActionCtx;

		await expect(
			attemptSystemEmail(ctx, {
				to: 'admin@example.test',
				from: 'Owlat <noreply@example.test>',
				subject: 'Deliverability regression',
				content: paragraphsEmail('Deliverability regression', undefined, ['Regression']),
				idempotencyKey: 'stable-attempt-key',
			})
		).resolves.toEqual({
			status: 'failed',
			provider: 'ses',
			errorCode: EmailErrorCode.SERVER_ERROR,
			errorMessage: 'readiness service unavailable',
			retryDisposition: 'safe_to_retry',
		});
	});

	it.each([
		{ provider: 'mta', keyOf: (init: RequestInit) => JSON.parse(init.body as string).messageId },
		{
			provider: 'emailit',
			keyOf: (init: RequestInit) => new Headers(init.headers).get('Idempotency-Key'),
		},
	])(
		'$provider: repeats an open outcome under one key when the caller has none',
		async ({ provider, keyOf }) => {
			vi.useFakeTimers();
			vi.stubEnv('EMAIL_PROVIDER', provider);
			vi.stubEnv('MTA_API_URL', 'https://mta.test');
			vi.stubEnv('MTA_API_KEY', 'test-key');
			vi.stubEnv('EMAILIT_API_KEY', 'test-key');
			const fetchMock = vi
				.fn(async (_url: string, _init: RequestInit) => new Response('', { status: 502 }))
				.mockResolvedValueOnce(new Response('', { status: 502 }));
			vi.stubGlobal('fetch', fetchMock);
			const ctx = {
				runQuery: vi.fn(async () => true),
				scheduler: { runAfter: vi.fn(async () => undefined) },
			} as unknown as ActionCtx;

			const pending = attemptSystemEmail(ctx, {
				to: 'admin@example.test',
				from: 'Owlat <noreply@example.test>',
				subject: 'Reset your password',
				content: paragraphsEmail('Reset your password', undefined, ['Reset']),
			});
			await vi.runAllTimersAsync();
			const outcome = await pending;

			const keys = fetchMock.mock.calls.map(([, init]) => keyOf(init));
			expect(keys.length).toBeGreaterThan(1);
			expect(keys[0]).toBeTruthy();
			expect(new Set(keys).size).toBe(1);
			expect(outcome.status).toBe('failed');
		}
	);
});
