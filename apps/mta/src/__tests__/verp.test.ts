import { describe, it, expect } from 'vitest';
import { buildVerpAddress, parseVerpAddress } from '../bounce/verp.js';

describe('VERP encoding/decoding', () => {
	const domain = 'bounces.owlat.com';

	it('should handle unicode messageId', () => {
		const messageId = 'msg-日本語-test';
		const verp = buildVerpAddress(messageId, domain);
		expect(parseVerpAddress(verp)).toBe(messageId);
	});
});
