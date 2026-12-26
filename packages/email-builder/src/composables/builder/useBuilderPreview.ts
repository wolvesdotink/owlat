import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';
import type { EditorBlock, EmailTheme, Variable, VariableType } from '../../types';
import type { PreviewRenderOptions } from '../../preview/types';
import { languageDirection } from '@owlat/shared/languageDirection';
import { fillPreviewVariables } from '../../utils/variables';
import { usePreview } from '../usePreview';

interface UseBuilderPreviewOptions {
	canvasBlocks: Ref<EditorBlock[]>;
	blocksVersion: Ref<number>;
	formSubject: Ref<string>;
	theme: ComputedRef<Required<EmailTheme>>;
	variableType: ComputedRef<VariableType>;
	showMandatoryUnsubscribeFooter: ComputedRef<boolean>;
	/** The company name and postal address the footer shows. */
	senderAddress: ComputedRef<string | undefined>;
	/** Show the "View in browser" line of a campaign. */
	showViewInBrowser: ComputedRef<boolean>;
	/** The author's own text/plain body. */
	plainTextOverride: ComputedRef<string | undefined>;
	variables: ComputedRef<Variable[]>;
	/** The email's own preview text, rendered as the preheader. */
	previewText: ComputedRef<string | undefined>;
	/** The language the email is written in. */
	language: ComputedRef<string | undefined>;
	/** The web app's public origin, for the renderer's own assets. */
	assetBaseUrl: ComputedRef<string | undefined>;
}

/**
 * The builder's preview: the rendered email and everything the previewer
 * shows about it, re-rendered while a preview is open.
 */
export function useBuilderPreview({
	canvasBlocks,
	blocksVersion,
	formSubject,
	theme,
	variableType,
	showMandatoryUnsubscribeFooter,
	senderAddress,
	showViewInBrowser,
	plainTextOverride,
	variables,
	previewText,
	language,
	assetBaseUrl,
}: UseBuilderPreviewOptions) {
	// Preview — driven entirely by usePreview, which wires the renderer's HTML /
	// plain-text / analysis / diff generation through the user-controllable
	// render options (base width, direction, custom CSS, web fonts, preheader,
	// title, variables, minify, CSS inlining, …). The RenderOptionsPanel in the
	// previewer emits update:render-options; we own the backing ref so every
	// control actually re-renders the preview.
	const renderOptions = ref<Partial<PreviewRenderOptions>>({});

	const preview = usePreview({
		canvasBlocks,
		theme,
		variableType,
		showMandatoryUnsubscribeFooter,
		senderAddress,
		showViewInBrowser,
		plainTextOverride,
		renderOptions,
		variables,
		previewText,
		language,
		assetBaseUrl,
	});
	const { previewMode, previewDarkMode, regenerate, regenerateHtml } = preview;

	// What the render options panel shows. It sends its whole set on every change,
	// so it has to start from the theme's width and the email's own language and
	// direction.
	const panelRenderOptions = computed<Partial<PreviewRenderOptions>>(() => ({
		baseWidth: theme.value.baseWidth,
		...(language.value === undefined
			? {}
			: { lang: language.value, direction: languageDirection(language.value) }),
		...renderOptions.value,
	}));

	// The preview fills the subject's tokens the way it fills the body's, so the
	// inbox line reads "Alex invited you" instead of "{{inviterName}} invited you".
	const previewSubject = computed(() =>
		fillPreviewVariables(formSubject.value, {
			values: preview.previewValues.value,
			labels: Object.fromEntries(variables.value.map((v) => [v.key, v.label])),
		})
	);

	// The inbox preview line next to the subject, its tokens filled the same way.
	const previewPreheader = computed(() =>
		fillPreviewVariables(renderOptions.value.preheaderText ?? previewText.value ?? '', {
			values: preview.previewValues.value,
			labels: Object.fromEntries(variables.value.map((v) => [v.key, v.label])),
		})
	);

	// Keep the live editing reactivity the canvas had before: while a non-edit
	// preview is open, re-render the moment the blocks change.
	watch(blocksVersion, () => {
		if (previewMode.value !== 'edit') regenerate();
	});
	// A co-editor can change these while this preview is open, and the brand kit
	// with the address can load after it opened.
	watch(
		[
			previewText,
			language,
			() => theme.value.isLightOnly,
			showMandatoryUnsubscribeFooter,
			senderAddress,
			showViewInBrowser,
		],
		() => {
			if (previewMode.value !== 'edit') regenerateHtml();
		}
	);

	// Dark-mode toggle from the previewer re-renders the HTML against the new mode;
	// plain text and Block validation do not depend on it.
	function handlePreviewDarkMode(value: boolean) {
		previewDarkMode.value = value;
		if (previewMode.value !== 'edit') regenerateHtml();
	}

	return {
		renderOptions,
		panelRenderOptions,
		previewMode,
		previewDarkMode,
		previewHtml: preview.generatedHtml,
		previewSentHtml: preview.sentHtml,
		isGeneratingHtml: preview.isGeneratingHtml,
		previewPlainText: preview.plainText,
		previewPlainTextSource: preview.plainTextSource,
		previewPlainTextFooter: preview.plainTextFooter,
		previewLeftOutBlocks: preview.leftOutBlocks,
		previewShowsEveryBlock: preview.showsEveryBlock,
		previewRenderWarnings: preview.renderWarnings,
		previewEmailAnalysis: preview.emailAnalysis,
		previewHealthScore: preview.healthScore,
		previewValidationIssues: preview.validationIssues,
		previewEmailDiff: preview.emailDiff,
		previewDiffRequested: preview.diffRequested,
		previewHtmlChanged: preview.htmlChanged,
		togglePreviewMode: preview.togglePreviewMode,
		previewSubject,
		previewPreheader,
		handlePreviewDarkMode,
	};
}
