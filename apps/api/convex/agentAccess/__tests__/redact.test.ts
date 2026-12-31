import { describe, expect, it } from 'vitest';
import { HIDDEN, redact } from '../redact';

const shown = (value: unknown) => redact(value, { hidesUrls: false });

describe('redact', () => {
	it('hides text under a name that says secret, at any depth', () => {
		expect(
			shown({
				secret: 'abc',
				apiKey: 'abc',
				embeddingApiKeyPreview: { keyPreview: 'sk-…4f' },
				rows: [{ smtpPassword: 'abc', doiToken: 'abc', name: 'kept' }],
				credentials: { user: 'abc', nested: ['abc'] },
			})
		).toEqual({
			secret: HIDDEN,
			apiKey: HIDDEN,
			embeddingApiKeyPreview: { keyPreview: HIDDEN },
			rows: [{ smtpPassword: HIDDEN, doiToken: HIDDEN, name: 'kept' }],
			credentials: { user: HIDDEN, nested: [HIDDEN] },
		});
	});

	it('keeps whether a secret is set, how much was used and names that only sound alike', () => {
		const value = {
			hasApiKey: true,
			password: null,
			token: '',
			inputTokens: 1200,
			key: 'first_name',
			continueCursor: 'abc',
		};
		expect(shown(value)).toEqual(value);
	});

	it('hides a secret Owlat minted and a private key wherever they stand', () => {
		const pem = '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----';
		expect(shown(`use lm_live_${'a'.repeat(32)} or whsec_${'b'.repeat(32)}`)).toBe(
			`use ${HIDDEN} or ${HIDDEN}`
		);
		expect(shown({ note: `before ${pem} after` })).toEqual({ note: `before ${HIDDEN} after` });
		expect(shown('-----BEGIN RSA PRIVATE KEY-----\ncut off')).toBe(HIDDEN);
	});

	it('hides the secret of a connected app, part of a key and a link to a stored file', () => {
		expect(
			shown({
				note: `cah_${'a-_b'.repeat(8)}`,
				keyHint: 'x9f2',
				secretAccessKey: 'abc',
				url: 'https://api.example.com/api/storage/7c9e6679-7425-40de-944b-e07fc1f90ae7',
			})
		).toEqual({ note: HIDDEN, keyHint: HIDDEN, secretAccessKey: HIDDEN, url: HIDDEN });
	});

	it('shows only the origin of web addresses where asked to', () => {
		const value = { url: 'https://hooks.example.com/T0/s3cr3t', home: 'https://example.com' };
		expect(redact(value, { hidesUrls: true })).toEqual({
			url: `https://hooks.example.com/${HIDDEN}`,
			home: 'https://example.com',
		});
		expect(shown(value)).toEqual(value);
		expect(redact('https://user:pw@example.com/x', { hidesUrls: true })).not.toContain('pw');
	});

	it('answers data JSON can hold', () => {
		expect(shown({ count: 5n, bytes: new ArrayBuffer(2) })).toEqual({ count: '5', bytes: HIDDEN });
	});
});
