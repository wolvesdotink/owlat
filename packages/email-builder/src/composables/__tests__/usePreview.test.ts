import { describe, it, expect } from 'vitest';
import { ref, computed, nextTick } from 'vue';
import { usePreview, type PreviewRenderOptions } from '../usePreview';
import { defaultTheme } from '../../defaults';
import { renderFooterSection } from '@owlat/email-renderer/send-section';
import type { EditorBlock, VariableType } from '../../types';

/**
 * Behavioural tests for `usePreview` — the composable that drives the editor's
 * Preview mode. It was previously exported but had zero callers, so none of its
 * wiring was exercised. EmailBuilder now owns a `renderOptions` ref and consumes
 * this composable, so these tests pin the contract the editor relies on:
 *
 *  - entering preview generates HTML, plain text and analysis together,
 *  - the render options (custom CSS, base width, …) actually flow into the
 *    regenerated output while a preview is open (the core gap that was broken),
 *  - leaving and re-entering preview keeps everything consistent.
 */

function textBlock(id: string, html: string): EditorBlock {
	return {
		id,
		type: 'text',
		content: { html, blockType: 'paragraph', fontSize: 16, textColor: '#111111' },
	};
}

function setup(renderOptions = ref<Partial<PreviewRenderOptions>>({})) {
	const canvasBlocks = ref<EditorBlock[]>([textBlock('a', 'Hello preview world')]);
	const preview = usePreview({
		canvasBlocks,
		theme: computed(() => defaultTheme),
		variableType: computed<VariableType>(() => 'personalization'),
		showMandatoryUnsubscribeFooter: computed(() => false),
		renderOptions,
	});
	return { canvasBlocks, renderOptions, preview };
}

describe('usePreview', () => {
	it('starts in edit mode with empty derived artifacts', () => {
		const { preview } = setup();
		expect(preview.previewMode.value).toBe('edit');
		expect(preview.generatedHtml.value).toBe('');
		expect(preview.plainText.value).toBe('');
		expect(preview.emailAnalysis.value).toBeNull();
	});

	it('flows render options into the regenerated preview', async () => {
		const { renderOptions, preview } = setup();
		preview.togglePreviewMode();
		expect(preview.generatedHtml.value).not.toContain('owlat-render-options-marker');

		renderOptions.value = { customCss: '.owlat-render-options-marker { color: red }' };
		await nextTick();

		// The render-options watch re-renders, so the control is no longer a no-op.
		expect(preview.generatedHtml.value).toContain('owlat-render-options-marker');
	});

	it('honours the title render option in the generated head', async () => {
		const { renderOptions, preview } = setup();
		preview.togglePreviewMode();

		renderOptions.value = { title: 'My Custom Title' };
		await nextTick();

		expect(preview.generatedHtml.value).toContain('My Custom Title');
	});

	it('shows a light-only email the same with the dark preview on', () => {
		const preview = usePreview({
			canvasBlocks: ref<EditorBlock[]>([textBlock('a', 'Hello')]),
			theme: computed(() => ({ ...defaultTheme, isLightOnly: true })),
			variableType: computed(() => 'personalization' as const),
			showMandatoryUnsubscribeFooter: computed(() => false),
		});
		preview.togglePreviewMode();
		const light = preview.generatedHtml.value;
		expect(light).not.toContain('prefers-color-scheme');

		preview.previewDarkMode.value = true;
		preview.regenerateHtml();
		expect(preview.generatedHtml.value).toBe(light);
	});

	it('re-renders the open preview when blocks would change via regenerate()', () => {
		const { canvasBlocks, preview } = setup();
		preview.togglePreviewMode();
		expect(preview.generatedHtml.value).toContain('Hello preview world');

		canvasBlocks.value = [textBlock('a', 'Edited body copy')];
		preview.regenerate();

		expect(preview.generatedHtml.value).toContain('Edited body copy');
		expect(preview.plainText.value).toContain('Edited body copy');
	});

	it('fills {{variables}} in the preview from the Variable Values panel', async () => {
		const renderOptions = ref<Partial<PreviewRenderOptions>>({});
		const canvasBlocks = ref<EditorBlock[]>([textBlock('a', 'Hi {{first_name}}, welcome')]);
		const preview = usePreview({
			canvasBlocks,
			theme: computed(() => defaultTheme),
			variableType: computed<VariableType>(() => 'personalization'),
			showMandatoryUnsubscribeFooter: computed(() => false),
			renderOptions,
		});
		preview.togglePreviewMode();

		// No value set → sample default, never the raw token.
		expect(preview.generatedHtml.value).toContain('Hi Alex, welcome');
		expect(preview.generatedHtml.value).not.toContain('{{first_name}}');

		renderOptions.value = { variableValues: { first_name: 'Marcel' } };
		await nextTick();

		expect(preview.generatedHtml.value).toContain('Hi Marcel, welcome');
		expect(preview.plainText.value).toContain('Hi Marcel, welcome');
	});

	it('defaults unknown variables to their label or humanized key', () => {
		const canvasBlocks = ref<EditorBlock[]>([
			textBlock('a', 'Your {{plan_tier}} plan, code {{coupon_code}}'),
		]);
		const preview = usePreview({
			canvasBlocks,
			theme: computed(() => defaultTheme),
			variableType: computed<VariableType>(() => 'personalization'),
			showMandatoryUnsubscribeFooter: computed(() => false),
			variables: computed(() => [{ key: 'plan_tier', label: 'Plan Tier' }]),
		});
		preview.togglePreviewMode();

		expect(preview.generatedHtml.value).toContain('Your Plan Tier plan');
		expect(preview.generatedHtml.value).toContain('code Coupon code');
	});

	it("shows the branch a condition's example selects and a repeat's example rows", async () => {
		const conditional = (
			id: string,
			html: string,
			value: string,
			operator: 'equals' | 'notEquals'
		) =>
			({
				...textBlock(id, html),
				content: {
					...textBlock(id, html).content,
					condition: { variable: 'isExpress', operator, value },
				},
			}) as EditorBlock;
		const canvasBlocks = ref<EditorBlock[]>([
			textBlock('a', 'Hi {{customerName}}'),
			conditional('express', 'Arrives tomorrow', 'true', 'equals'),
			conditional('standard', 'Arrives in five days', 'true', 'notEquals'),
			{
				...textBlock('line', '{{item.quantity}} x {{item.name}}'),
				content: {
					...textBlock('line', '').content,
					html: '{{item.quantity}} x {{item.name}}',
					repeat: { variable: 'items', itemAlias: 'item' },
				},
			} as EditorBlock,
		]);
		const variables = ref([
			{ key: 'customerName', label: 'customerName', previewValue: 'Alex Example' },
			{ key: 'isExpress', label: 'isExpress', previewValue: 'true' },
			{
				key: 'items',
				label: 'items',
				previewValue: JSON.stringify([
					{ name: 'Notebook', quantity: 2 },
					{ name: 'Pen', quantity: 5 },
				]),
			},
		]);
		const renderOptions = ref<Partial<PreviewRenderOptions>>({});
		const preview = usePreview({
			canvasBlocks,
			theme: computed(() => defaultTheme),
			variableType: computed<VariableType>(() => 'data'),
			showMandatoryUnsubscribeFooter: computed(() => false),
			renderOptions,
			variables,
		});
		preview.togglePreviewMode();

		const html = preview.generatedHtml.value;
		expect(html).toContain('Hi Alex Example');
		expect(html).toContain('Arrives tomorrow');
		expect(html).not.toContain('Arrives in five days');
		expect(html).toContain('2 x Notebook');
		expect(html).toContain('5 x Pen');

		// An example edited while the preview is open shows at once, and the
		// Variable Values panel still overrides it.
		variables.value = variables.value.map((v) =>
			v.key === 'isExpress' ? { ...v, previewValue: 'false' } : v
		);
		await nextTick();
		expect(preview.generatedHtml.value).toContain('Arrives in five days');
		renderOptions.value = { variableValues: { customerName: 'Sam' } };
		await nextTick();
		expect(preview.generatedHtml.value).toContain('Hi Sam');
		// Rendered once for the change, so the diff still has the render before it.
		expect(preview.htmlChanged.value).toBe(true);
	});

	it("renders the email's preview text as the preheader unless a render option sets one", async () => {
		const canvasBlocks = ref<EditorBlock[]>([textBlock('a', 'Body')]);
		const renderOptions = ref<Partial<PreviewRenderOptions>>({ variableValues: { name: 'Ada' } });
		const preview = usePreview({
			canvasBlocks,
			theme: computed(() => defaultTheme),
			variableType: computed<VariableType>(() => 'data'),
			showMandatoryUnsubscribeFooter: computed(() => false),
			renderOptions,
			previewText: ref('Hi {{name}}, your receipt'),
		});
		preview.togglePreviewMode();
		expect(preview.generatedHtml.value).toContain('>Hi Ada, your receipt</div>');
		expect(preview.plainText.value).not.toContain('receipt');

		renderOptions.value = { ...renderOptions.value, preheaderText: 'Override' };
		await nextTick();
		expect(preview.generatedHtml.value).toContain('>Override</div>');
		expect(preview.generatedHtml.value).not.toContain('your receipt');
	});

	it('shows the footer the send adds, in the language of the email', () => {
		const senderAddress = ref<string | undefined>('Northwind\n1 Example Street');
		const renderOptions = ref<Partial<PreviewRenderOptions>>({});
		const canvasBlocks = ref<EditorBlock[]>([textBlock('a', 'Body')]);
		const preview = usePreview({
			canvasBlocks,
			theme: computed(() => ({ ...defaultTheme, backgroundColor: 'navy', baseWidth: 640 })),
			variableType: computed<VariableType>(() => 'personalization'),
			showMandatoryUnsubscribeFooter: computed(() => true),
			renderOptions,
			senderAddress,
			language: ref('de-AT'),
		});
		const html = preview.generateEmailHtml();
		const footer = renderFooterSection(
			{ width: 640, fontFamily: defaultTheme.fontFamily, backgroundColor: '#000080' },
			{
				unsubscribeUrl: '#',
				preferenceUrl: '#',
				language: 'de',
				senderAddress: 'Northwind\n1 Example Street',
			}
		);
		expect(footer).toContain('Northwind<br>1 Example Street');
		expect(footer).toContain('Einstellungen verwalten');
		expect(html).toContain(`${footer}</body>`);

		// A cleared width field in the render options sends an empty string.
		renderOptions.value = { baseWidth: '' as unknown as number };
		expect(preview.generateEmailHtml()).toContain(`${footer}</body>`);

		// A brand kit footer block prints the address, so the footer leaves it out.
		const block = textBlock('b', '<strong>Northwind</strong><br>1 Example Street');
		Object.assign(block.content, { postalAddress: true });
		canvasBlocks.value = [block];
		expect(preview.generateEmailHtml().match(/1 Example Street/g)).toHaveLength(1);
	});

	it('puts the footer on the dark page in the dark preview', () => {
		const preview = usePreview({
			canvasBlocks: ref<EditorBlock[]>([textBlock('a', 'Body')]),
			theme: computed(() => ({ ...defaultTheme, darkModeBackgroundColor: '#101010' })),
			variableType: computed<VariableType>(() => 'personalization'),
			showMandatoryUnsubscribeFooter: computed(() => true),
		});
		// The footer carries the class, and the dark styles recolour it with the page.
		const html = preview.generateEmailHtml(true);
		expect(html.slice(html.indexOf('</center>'))).toContain(' class="body-bg" ');
		expect(html).toContain('body,.body-bg{background-color:#101010!important}');
	});

	it("loads the renderer's own icons from the web app's origin, as the sent email does", () => {
		const preview = usePreview({
			canvasBlocks: ref<EditorBlock[]>([
				{
					id: 's',
					type: 'social',
					content: { links: [{ platform: 'github', url: 'https://example.com', enabled: true }] },
				} as unknown as EditorBlock,
			]),
			theme: computed(() => defaultTheme),
			variableType: computed<VariableType>(() => 'personalization'),
			showMandatoryUnsubscribeFooter: computed(() => false),
			assetBaseUrl: ref('https://mail.example.com'),
		});
		expect(preview.generateEmailHtml()).toContain(
			'src="https://mail.example.com/social-icons/badge/github.png"'
		);
	});

	it('toggles back to edit mode', () => {
		const { preview } = setup();
		preview.togglePreviewMode();
		expect(preview.previewMode.value).toBe('preview');
		preview.togglePreviewMode();
		expect(preview.previewMode.value).toBe('edit');
	});
});

describe('usePreview — plain-text override source', () => {
	it('declares the email language and its direction unless the panel overrides them', () => {
		const renderOptions = ref<Partial<PreviewRenderOptions>>({});
		const preview = usePreview({
			canvasBlocks: ref<EditorBlock[]>([textBlock('a', 'مرحبا')]),
			theme: computed(() => defaultTheme),
			variableType: computed<VariableType>(() => 'personalization'),
			showMandatoryUnsubscribeFooter: computed(() => false),
			renderOptions,
			language: ref('ar'),
		});
		expect(preview.generateEmailHtml()).toContain(' lang="ar" dir="rtl"');

		renderOptions.value = { direction: 'ltr' };
		expect(preview.generateEmailHtml()).not.toContain('dir="rtl"');
	});
});
