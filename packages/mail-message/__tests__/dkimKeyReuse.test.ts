/**
 * A sender signs a whole campaign with one key, so the key is parsed once and
 * not once per message.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrivateKey, generateKeyPairSync, KeyObject } from 'node:crypto';
import type * as nodeCrypto from 'node:crypto';
import { signMessage, type DkimSigningKey } from '../src/compose/dkim';

const signedWith = vi.hoisted((): unknown[] => []);

vi.mock('node:crypto', async (importOriginal) => {
	const real = await importOriginal<typeof nodeCrypto>();
	return {
		...real,
		createPrivateKey: vi.fn(real.createPrivateKey),
		createSign: (algorithm: string) => {
			const signer = real.createSign(algorithm);
			const sign = signer.sign.bind(signer) as (key: unknown, encoding: string) => string;
			signer.sign = ((key: unknown, encoding: string) => {
				signedWith.push(key);
				return sign(key, encoding);
			}) as typeof signer.sign;
			return signer;
		},
	};
});

const newKey = (): DkimSigningKey => ({
	domainName: 'owlat.test',
	keySelector: 's1',
	privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 })
		.privateKey.export({ type: 'pkcs8', format: 'pem' })
		.toString(),
});

const message = (n: number): Buffer =>
	Buffer.from(`From: a@owlat.test\r\nTo: r${n}@owlat.test\r\nSubject: Hi\r\n\r\nBody ${n}\r\n`);

describe('signing key reuse', () => {
	beforeEach(() => {
		vi.mocked(createPrivateKey).mockClear();
		signedWith.length = 0;
	});

	it('parses the key once for many messages', () => {
		const key = newKey();
		// Each send resolves its own copy of the key.
		for (let n = 0; n < 50; n++) signMessage(message(n), { ...key }, 0);
		expect(createPrivateKey).toHaveBeenCalledTimes(1);
		expect(signedWith).toHaveLength(50);
		expect(signedWith[0]).toBeInstanceOf(KeyObject);
		expect(new Set(signedWith).size).toBe(1);
	});

	it('signs with the new key as soon as the domain has one', () => {
		const [before, after] = [newKey(), newKey()];
		const first = signMessage(message(1), before, 0);
		const rotated = signMessage(message(1), after, 0);
		expect(rotated.equals(first)).toBe(false);
		expect(signMessage(message(1), before, 0).equals(first)).toBe(true);
		expect(createPrivateKey).toHaveBeenCalledTimes(2);
	});

	it('throws on a key that does not parse, every time', () => {
		const broken = { ...newKey(), privateKey: 'not a key' };
		expect(() => signMessage(message(1), broken, 0)).toThrow();
		expect(() => signMessage(message(1), broken, 0)).toThrow();
	});
});
