import { describe, expect, it } from 'vitest';
import { DEFAULT_EMAIL_BASE_WIDTH, DEFAULT_EMAIL_THEME } from '../emailDefaults';

// The renderer, the builder canvas and the web settings page all read these.
// A change here changes every rendered email, so the values are pinned: update
// this test only together with the renderer goldens.
describe('emailDefaults', () => {
	it('uses the shared base width as the theme width', () => {
		expect(DEFAULT_EMAIL_BASE_WIDTH).toBe(600);
		expect(DEFAULT_EMAIL_THEME.baseWidth).toBe(DEFAULT_EMAIL_BASE_WIDTH);
	});
});
