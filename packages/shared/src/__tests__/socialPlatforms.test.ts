import { describe, it, expect } from 'vitest';
import { SOCIAL_PLATFORMS } from '../types/blocks';

describe('SOCIAL_PLATFORMS', () => {
	it('gives every platform a non-empty label', () => {
		for (const [platform, meta] of Object.entries(SOCIAL_PLATFORMS)) {
			expect(meta.label, platform).toBeTruthy();
		}
	});
});
