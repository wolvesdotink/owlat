import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { buildRenderOptions, renderEmailHtml } from '../index';

const theme = {
	primaryColor: '#0f766e',
	fontFamily: 'Georgia, serif',
	backgroundColor: '#eeeeee',
};
const organization = { theme, assetBaseUrl: 'https://mail.example.com' };
const email = {
	variableType: 'personalization' as const,
	language: 'ar',
	previewText: 'New arrivals',
	isLightOnly: undefined,
};

describe('buildRenderOptions', () => {
	it('renders every setting of the email and the organisation', () => {
		const blocks = [
			{
				id: 's',
				type: 'social',
				content: { links: [{ platform: 'github', url: 'https://example.com', enabled: true }] },
			},
		] as unknown as EditorBlock[];
		const html = renderEmailHtml(blocks, buildRenderOptions(email, organization));
		expect(html).toContain(' lang="ar" dir="rtl"');
		expect(html).toContain('New arrivals');
		expect(html).toContain('#eeeeee');
		expect(html).toContain('src="https://mail.example.com/social-icons/badge/github.png"');
	});

	it('takes the direction from the language unless the caller sets it', () => {
		expect(buildRenderOptions(email, organization).direction).toBe('rtl');
		expect(buildRenderOptions(email, organization, { direction: 'ltr' }).direction).toBe('ltr');
		expect(buildRenderOptions(email, organization, { direction: undefined }).direction).toBe('rtl');
	});

	it('refuses a caller that leaves out a setting', () => {
		buildRenderOptions(
			// @ts-expect-error -- the language is missing
			{ variableType: 'data', previewText: undefined, isLightOnly: undefined },
			organization
		);
		buildRenderOptions(
			// @ts-expect-error -- the preview text is missing
			{ variableType: 'data', language: 'de', isLightOnly: undefined },
			organization
		);
		buildRenderOptions(
			// @ts-expect-error -- the light-only choice is missing
			{ variableType: 'data', language: 'de', previewText: undefined },
			organization
		);
		// @ts-expect-error -- the asset base URL is missing
		buildRenderOptions(email, { theme });
		// @ts-expect-error -- the theme is missing
		buildRenderOptions(email, { assetBaseUrl: undefined });
		// @ts-expect-error -- a setting of the email is not an extra
		buildRenderOptions(email, organization, { lang: 'de' });
	});
});
