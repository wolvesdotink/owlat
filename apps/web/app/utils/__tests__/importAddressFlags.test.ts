import { describe, expect, it } from 'vitest';
import { flagImportAddresses } from '../importAddressFlags';

describe('flagImportAddresses', () => {
	it('counts each distinct domain once, the most used first', () => {
		const { domains } = flagImportAddresses([
			'a@one.example',
			'b@Two.example',
			'c@two.example',
			'd@münchen.example',
		]);
		expect(domains).toEqual([
			{ domain: 'two.example', count: 2 },
			{ domain: 'one.example', count: 1 },
			{ domain: 'xn--mnchen-3ya.example', count: 1 },
		]);
	});

	it('suggests the provider for a known misspelling', () => {
		expect(
			flagImportAddresses(['a@gmial.com', 'b@GMIAL.com', 'c@hotmial.com', 'd@gmail.com']).typos
		).toEqual([
			{ domain: 'gmial.com', count: 2, suggested: 'gmail.com' },
			{ domain: 'hotmial.com', count: 1, suggested: 'hotmail.com' },
		]);
	});

	it('does not flag real domains one letter away from a provider', () => {
		expect(
			flagImportAddresses(['a@ymail.com', 'b@aon.com', 'c@fastmail.fm', 'd@mail.com']).typos
		).toEqual([]);
	});

	it('counts role addresses, with or without a tag, and not names that contain one', () => {
		expect(
			flagImportAddresses([
				'Info@acme.example',
				'noreply@acme.example',
				'abuse+list@acme.example',
				'infoline@acme.example',
				'ada@acme.example',
			]).roleCount
		).toBe(3);
	});
});
