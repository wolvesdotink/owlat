import { describe, expect, it } from 'vitest';
import {
	classifySmtpTlsCertificate,
	dkimSigningReadiness,
	inspectSmtpTlsCertificate,
	queueIntakeReadiness,
} from '../health.js';

describe('SMTP TLS certificate readiness', () => {
	const now = Date.UTC(2026, 6, 26);

	it('warns when a confirmed certificate expires within fourteen days', () => {
		expect(
			classifySmtpTlsCertificate(
				{
					hostname: 'mail.example.test',
					isHostnameMatched: true,
					validFrom: now - 1_000,
					validTo: now + 13 * 24 * 60 * 60 * 1_000,
				},
				now
			)
		).toMatchObject({ status: 'warn', reason: 'expires-within-14-days' });
	});

	it('fails missing and malformed configured certificates honestly', () => {
		expect(inspectSmtpTlsCertificate(undefined, 'mail.example.test', now)).toMatchObject({
			status: 'fail',
			reason: 'certificate-not-configured',
		});
		expect(inspectSmtpTlsCertificate('not a certificate', 'mail.example.test', now)).toMatchObject({
			status: 'fail',
			reason: 'certificate-invalid',
		});
	});

	it('reports a watched certificate that has not been published yet as pending', () => {
		expect(inspectSmtpTlsCertificate(undefined, 'mail.example.test', now, true)).toMatchObject({
			status: 'fail',
			reason: 'certificate-pending',
		});
	});
});

describe('DKIM signing readiness', () => {
	it('is ok with no held domain', () => {
		expect(dkimSigningReadiness([])).toEqual({ status: 'ok', held: [] });
	});

	it('names each held domain and its cause', () => {
		const held = [{ domain: 'brand.example', cause: 'no_key' as const, since: 1 }];
		expect(dkimSigningReadiness(held)).toEqual({ status: 'held', held });
	});
});

describe('queue intake readiness', () => {
	it('names the classes the intake refuses, and what fills the queue', () => {
		expect(queueIntakeReadiness({ personal: 40, transactional: 900, bulk: 8_100 })).toEqual({
			waiting: 9_040,
			intake: {
				personal: { waiting: 40, limit: 10_000, isFull: false },
				transactional: { waiting: 900, limit: 9_000, isFull: true },
				bulk: { waiting: 8_100, limit: 8_000, isFull: true },
			},
		});
	});

	it('takes a message while the queue is exactly at the limit', () => {
		const { intake } = queueIntakeReadiness({ personal: 0, transactional: 0, bulk: 8_000 });
		expect(intake.bulk.isFull).toBe(false);
	});
});
