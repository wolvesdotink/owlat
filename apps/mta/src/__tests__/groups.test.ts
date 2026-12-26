import { describe, it, expect } from 'vitest';
import { buildGroupKey, extractDomain } from '../queue/groups.js';

describe('extractDomain', () => {
	it('should use last @ for addresses with multiple @', () => {
		expect(extractDomain('"user@local"@example.com')).toBe('example.com');
	});
});

describe('buildGroupKey', () => {
	it('prefixes a dedicated lane and still lowercases the domain', () => {
		expect(buildGroupKey('transactional', 'GMail.com', 'postbox')).toBe(
			'postbox:transactional:gmail.com'
		);
		expect(buildGroupKey('transactional', 'gmail.com', undefined)).toBe('transactional:gmail.com');
	});
});
