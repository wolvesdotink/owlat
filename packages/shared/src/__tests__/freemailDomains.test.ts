import { describe, expect, it } from 'vitest';
import { isFreemailDomain } from '../freemailDomains';

describe('isFreemailDomain', () => {
	it('flags shared mailbox providers, including brand ccTLD variants', () => {
		for (const domain of [
			'gmail.com',
			'Outlook.com.',
			'posteo.de',
			'gmx.at',
			'yahoo.fr',
			'yahoo.co.uk',
			'yahoo.com.br',
			'hotmail.fr',
			'aol.co.uk',
			'yandex.by',
			'live.it',
			'live.com.au',
			'protonmail.ch',
		]) {
			expect(isFreemailDomain(domain)).toBe(true);
		}
	});

	it('leaves organisational domains alone', () => {
		for (const domain of [
			'acme-bank.com',
			'mail.google.dev',
			'gmailer.com',
			'outlook.acme.com',
			'yahoo.acme.com',
			'live.acme.com',
			'com',
			'',
			`gmail.com${'.'.repeat(400_000)}x`,
		]) {
			expect(isFreemailDomain(domain)).toBe(false);
		}
	});
});
