import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderOutgoingBodies } from '../outbound/derive';

describe('renderOutgoingBodies', () => {
	afterEach(() => vi.unstubAllEnvs());

	it('loads the social icons from the public web address', () => {
		vi.stubEnv('SITE_URL', 'https://mail.example.com');
		const { html } = renderOutgoingBodies(
			{
				composerMode: 'full',
				bodyBlocks: JSON.stringify([
					{
						id: 's',
						type: 'social',
						content: {
							links: [{ enabled: true, platform: 'github', url: 'https://example.com/owlat' }],
						},
					},
				]),
			},
			{ isLightOnly: false }
		);
		expect(html).toContain('src="https://mail.example.com/social-icons/badge/github.png"');
	});
});
