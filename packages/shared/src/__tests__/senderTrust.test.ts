import { describe, expect, it } from 'vitest';
import {
	namesTrustableSender,
	trustableAddress,
	trustableDomain,
	type SenderTrustFilter,
} from '../senderTrust';

describe('which sender a never-spam rule may name', () => {
	it('takes a domain of its own and refuses shared or incomplete ones', () => {
		expect(trustableDomain('@Shop.Example.')).toBe('shop.example');
		expect(trustableDomain('news.shop.example')).toBe('news.shop.example');
		for (const domain of [
			'gmail.com',
			'outlook.com',
			'gmx.de',
			'web.de',
			'mail.gmx.net',
			'com',
			'',
			undefined,
			'a@shop.example',
			'*.shop.example',
		]) {
			expect(trustableDomain(domain), String(domain)).toBeNull();
		}
	});

	it('takes one complete address, also at a shared mailbox domain', () => {
		expect(trustableAddress(' Ines@Gmail.com ')).toBe('ines@gmail.com');
		for (const address of ['ines', '@shop.example', 'a@b@shop.example', 'a, b@shop.example']) {
			expect(trustableAddress(address), address).toBeNull();
		}
	});

	it('needs every alternative to name a sender, and one of several requirements', () => {
		const sender = { field: 'from', op: 'equals', value: 'ines@shop.example' };
		const subject = { field: 'subject', op: 'contains', value: 'invoice' };
		const names = (conditions: SenderTrustFilter['conditions'], matchType?: 'any') =>
			namesTrustableSender({ conditions, matchType });
		expect(names([sender, subject])).toBe(true);
		expect(names([sender, subject], 'any')).toBe(false);
		expect(names([sender, sender], 'any')).toBe(true);
		expect(names([])).toBe(false);
		expect(names([{ ...sender, op: 'contains' }])).toBe(false);
		expect(names([{ ...sender, field: 'to' }])).toBe(false);
	});
});
