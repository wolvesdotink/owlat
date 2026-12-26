import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sesSendProvider, _resetSesClientCacheForTests } from '../index';
import { resolveSendTransport } from '../../transports';

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-ses', () => ({
	SESClient: class {
		send = send;
	},
	GetSendQuotaCommand: vi.fn(),
	SendRawEmailCommand: vi.fn(),
}));

describe('the limits of an SES account', () => {
	beforeEach(() => {
		_resetSesClientCacheForTests();
		vi.stubEnv('AWS_SES_REGION', 'us-east-1');
		vi.stubEnv('AWS_SES_ACCESS_KEY_ID', 'AKIA_TEST');
		vi.stubEnv('AWS_SES_SECRET_ACCESS_KEY', 'secret-test');
	});
	afterEach(() => vi.unstubAllEnvs());

	const read = () => sesSendProvider.readAccountLimits!(resolveSendTransport('ses'));

	it.each([
		{ answer: { MaxSendRate: 14, Max24HourSend: 50_000 }, rate: 14, quota: 50_000 },
		// SES writes "no limit" as -1.
		{ answer: { MaxSendRate: 500, Max24HourSend: -1 }, rate: 500, quota: undefined },
	])('reads $answer', async ({ answer, rate, quota }) => {
		send.mockResolvedValue({ ...answer, SentLast24Hours: 120 });
		expect(await read()).toEqual({
			maxPerSecond: rate,
			maxPer24Hours: quota,
			sentLast24Hours: 120,
		});
	});

	it('passes a refusal on', async () => {
		send.mockRejectedValue(new Error('not authorized to perform ses:GetSendQuota'));
		await expect(read()).rejects.toThrow('not authorized');
	});
});
