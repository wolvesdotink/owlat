import { describe, expect, it } from 'vitest';
import { useEmailHtmlRendering } from '../useEmailHtmlRendering';

const shared = {
	variableType: 'personalization' as const,
	organization: { theme: undefined, assetBaseUrl: 'https://mail.example.com' },
	previewText: 'New arrivals',
};

const textBlock = { id: 'a', type: 'text', content: { html: '<p>Saved block body</p>' } };

describe('useEmailHtmlRendering renderContentToHtml', () => {
	const { renderContentToHtml } = useEmailHtmlRendering();
	const render = (content: string) =>
		renderContentToHtml(content, { ...shared, language: undefined });

	it('renders a bare block array', () => {
		expect(render(JSON.stringify([textBlock]))).toContain('Saved block body');
	});

	// Regression: the private reader this composable used to carry only knew the
	// bare array, so a saved block's { blocks } envelope rendered an empty email.
	it('renders the { blocks } envelope a saved block is stored in', () => {
		expect(render(JSON.stringify({ blocks: [textBlock] }))).toContain('Saved block body');
	});

	it('renders an empty email for unreadable content instead of throwing', () => {
		expect(render('not json')).not.toContain('Saved block body');
	});
});

describe('useEmailHtmlRendering direction', () => {
	const { renderContentToHtml } = useEmailHtmlRendering();
	const render = (lang?: string) =>
		renderContentToHtml(JSON.stringify([textBlock]), { ...shared, language: lang });

	it('renders a right-to-left language with dir="rtl" and no other', () => {
		expect(render('ar')).toContain(' lang="ar" dir="rtl"');
		expect(render('en')).not.toContain('dir="rtl"');
		expect(render()).not.toContain('dir="rtl"');
	});
});

describe('useEmailHtmlRendering, as the stored email is rendered', () => {
	it('renders the preview text and loads the default icons from the public origin', () => {
		const { renderContentToHtml } = useEmailHtmlRendering();
		const social = {
			id: 's',
			type: 'social',
			content: { links: [{ platform: 'github', url: 'https://example.com', enabled: true }] },
		};
		const html = renderContentToHtml(JSON.stringify([social]), { ...shared, language: 'en' });
		expect(html).toContain('New arrivals');
		expect(html).toContain('src="https://mail.example.com/social-icons/badge/github.png"');
	});
});
