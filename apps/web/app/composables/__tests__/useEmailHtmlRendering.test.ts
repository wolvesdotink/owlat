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

	// Regression: the private reader this composable used to carry only knew the
	// bare array, so a saved block's { blocks } envelope rendered an empty email.
	it('renders the { blocks } envelope a saved block is stored in', () => {
		expect(render(JSON.stringify({ blocks: [textBlock] }))).toContain('Saved block body');
	});

	it('loads the web font a single block uses', () => {
		const block = {
			...textBlock,
			content: { ...textBlock.content, fontFamily: "'Lora', Georgia, serif" },
		};
		expect(render(JSON.stringify([textBlock]))).not.toContain('fonts.googleapis.com');
		expect(render(JSON.stringify([block]))).toContain('fonts.googleapis.com/css2?family=Lora');
	});

	it('keeps every conditional and repeated block of a transactional email, as the server does', () => {
		const logic = [
			{ condition: { variable: 'coupon', operator: 'exists' } },
			{ repeat: { variable: 'lines', itemAlias: 'line' } },
		];
		const content = JSON.stringify(
			logic.map((extra, i) => ({
				...textBlock,
				id: `b${i}`,
				content: { html: `<p>Block ${i}</p>`, ...extra },
			}))
		);
		const html = renderContentToHtml(content, {
			...shared,
			variableType: 'data',
			language: undefined,
		});
		expect(html).toContain('Block 0');
		expect(html).toContain('Block 1');
	});
});
