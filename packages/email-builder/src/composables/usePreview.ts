import { computed, ref, watch, type Ref, type ComputedRef } from 'vue';
import type {
	EditorBlock,
	PreviewMode,
	PreviewDevice,
	EmailTheme,
	Variable,
	VariableType,
} from '../types';
import { withSentParts } from '../utils/previewSentParts';
import { fillPreviewVariables } from '../utils/variables';
import {
	countLeftOut,
	previewConditionValues,
	withEveryBlock,
	type LeftOutBlocks,
} from '../utils/previewConditions';
import {
	buildRenderOptions as buildEmailRenderOptions,
	renderEmailHtml,
	renderPlainText,
	renderPlainTextOfEveryBlock,
	resolveBlockLogic,
	analyzeEmail,
	getEmailHealthScore,
	validateBlocks,
	diffEmails,
	plainColor,
} from '@owlat/email-renderer';
import { footerText, textPrintsAddress } from '@owlat/email-renderer/send-footer';
import { resolveSendRegions } from '@owlat/shared/sendRegions';
import type {
	RenderOptions,
	TargetClient,
	ValidationLevel,
	EmailHealthScore,
	EmailAnalysis,
	ValidationIssue,
	EmailDiff,
} from '@owlat/email-renderer';

export interface PreviewRenderOptions {
	baseWidth?: number;
	breakpoint?: number;
	fontUrls?: string[];
	customCss?: string;
	inlineCss?: boolean;
	variableValues?: Record<string, string>;
	linkTransform?: (url: string, context: { blockType: string; blockId: string }) => string;
	targetClient?: TargetClient;
	minify?: boolean;
	validationLevel?: ValidationLevel;
	title?: string;
	preheaderText?: string;
	lang?: string;
	direction?: 'ltr' | 'rtl';
}

export interface UsePreviewOptions {
	canvasBlocks: Ref<EditorBlock[]>;
	theme: ComputedRef<Required<EmailTheme>>;
	variableType: ComputedRef<VariableType>;
	showMandatoryUnsubscribeFooter: ComputedRef<boolean>;
	/** The company name and postal address the footer shows; see `EmailBuilderConfig`. */
	senderAddress?: Ref<string | undefined> | ComputedRef<string | undefined>;
	/** Show the "View in browser" line above the email; see `EmailBuilderConfig`. */
	showViewInBrowser?: Ref<boolean> | ComputedRef<boolean>;
	/** The author's own text/plain body, which goes out instead of the generated one. */
	plainTextOverride?: Ref<string | undefined> | ComputedRef<string | undefined>;
	renderOptions?: Ref<Partial<PreviewRenderOptions>>;
	/** Available variables (for default preview values via their labels) */
	variables?: Ref<Variable[]> | ComputedRef<Variable[]>;
	/**
	 * The email's own preview text: the preheader unless the render options set
	 * one, as the send renders it from the stored email.
	 */
	previewText?: Ref<string | undefined> | ComputedRef<string | undefined>;
	/**
	 * The language the email is written in: the document language and direction
	 * unless the render options set them.
	 */
	language?: Ref<string | undefined> | ComputedRef<string | undefined>;
	/** The web app's public origin, which the renderer's own assets load from. */
	assetBaseUrl?: Ref<string | undefined> | ComputedRef<string | undefined>;
}

export interface UsePreviewReturn {
	previewMode: Ref<PreviewMode>;
	previewDevice: Ref<PreviewDevice>;
	previewDarkMode: Ref<boolean>;
	generatedHtml: Ref<string>;
	/** The email as sent: `generatedHtml` without the dark-mode preview. */
	sentHtml: Ref<string>;
	isGeneratingHtml: Ref<boolean>;
	plainText: Ref<string>;
	/**
	 * The plain text an author's own version starts from: WITHOUT preview
	 * variable substitution, and with no block decided by a preview value.
	 */
	plainTextSource: Ref<string>;
	/** The footer the send adds below the text body; empty when it adds none. */
	plainTextFooter: ComputedRef<string>;
	/** The values the preview fills variables with, examples included. */
	previewValues: ComputedRef<Record<string, string>>;
	/** Blocks the preview's values leave out. */
	leftOutBlocks: Ref<LeftOutBlocks>;
	/** Show every Block whatever the values say. */
	showsEveryBlock: Ref<boolean>;
	renderWarnings: Ref<string[]>;
	emailAnalysis: Ref<EmailAnalysis | null>;
	healthScore: Ref<EmailHealthScore | null>;
	validationIssues: Ref<ValidationIssue[]>;
	/**
	 * Diff of the previous render against the current one. Computed only while
	 * `diffRequested` is true (the diff panel is open); null otherwise, and when
	 * there is no previous render.
	 */
	emailDiff: Readonly<Ref<EmailDiff | null>>;
	/** Set while a view needs `emailDiff`; flipping it on diffs the current render pair. */
	diffRequested: Ref<boolean>;
	/**
	 * Whether the last render changed the HTML: the pair `emailDiff` would report
	 * as not identical. Cheap, so it decides whether a diff is offered at all.
	 */
	htmlChanged: Readonly<Ref<boolean>>;

	generateEmailHtml: (darkMode?: boolean) => string;
	generatePlainText: (options?: { fillVariables?: boolean }) => string;
	runAnalysis: () => void;
	/** Re-render every artifact after a Block, theme or render-option change. */
	regenerate: () => void;
	/**
	 * Re-render only the HTML and its analysis (e.g. after a dark-mode change).
	 * Plain text and Block validation do not depend on dark mode and are kept.
	 */
	regenerateHtml: () => void;
	togglePreviewMode: () => void;
	toggleDarkModePreview: () => void;
}

/**
 * Composable for managing preview state
 */
export function usePreview(options: UsePreviewOptions): UsePreviewReturn {
	const {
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
	} = options;

	const previewMode = ref<PreviewMode>('edit');
	const previewDevice = ref<PreviewDevice>('desktop');
	const previewDarkMode = ref(false);
	const generatedHtml = ref('');
	const sentHtml = ref('');
	const isGeneratingHtml = ref(false);
	const plainText = ref('');
	const plainTextSource = ref('');
	const leftOutBlocks = ref<LeftOutBlocks>({ byCondition: 0, byList: 0 });
	const showsEveryBlock = ref(false);
	const renderWarnings = ref<string[]>([]);
	const emailAnalysis = ref<EmailAnalysis | null>(null);
	const healthScore = ref<EmailHealthScore | null>(null);
	const validationIssues = ref<ValidationIssue[]>([]);
	const diffRequested = ref(false);
	const previousHtml = ref('');
	// The dark-mode setting of the last render.
	let renderedDark = false;
	// Block validation for the current content, shared with health scoring.
	// `undefined` when validation threw, so health scoring runs its own pass.
	let contentValidationIssues: ValidationIssue[] | undefined;

	// What the preview fills tokens and decides conditions and repeats with: each
	// variable's own preview value (a transactional email's example), and over
	// it whatever the Variable Values panel sets.
	const exampleValues = computed<Record<string, string>>(() => {
		const values: Record<string, string> = {};
		for (const v of variables?.value ?? []) {
			if (v.previewValue !== undefined) values[v.key] = v.previewValue;
		}
		return values;
	});
	const previewValues = computed<Record<string, string>>(() => ({
		...exampleValues.value,
		...renderOptions?.value?.variableValues,
	}));

	const previewBlocks = (): EditorBlock[] =>
		showsEveryBlock.value ? withEveryBlock(canvasBlocks.value, regionValues()) : canvasBlocks.value;

	/** The email's render options, with what the render options panel sets over them. */
	const buildRenderOptions = (darkMode = false): RenderOptions => {
		const { lang, preheaderText, fontUrls = [], ...panel } = renderOptions?.value ?? {};
		return buildEmailRenderOptions(
			{
				variableType: variableType.value,
				language: lang ?? language?.value,
				previewText: preheaderText ?? previewText?.value,
				// The host puts the email's own choice into the theme it passes.
				isLightOnly: undefined,
			},
			{ theme: theme.value, assetBaseUrl: assetBaseUrl?.value },
			{
				...panel,
				// Added to the fonts the email loads, which the theme carries: the
				// renderer takes one list or the other.
				fontUrls: [...new Set([...theme.value.fontUrls, ...fontUrls])],
				darkMode,
				variableValues: previewValues.value,
				// Decided in `fillVariables`, by the send's own code.
				sendTimeBlockLogic: true,
			}
		);
	};

	// Preview-time variable substitution. The renderer intentionally leaves
	// {{var}} tokens in its output (send-time personalization is a separate
	// per-recipient backend pass), so the preview fills them here: user-set
	// Variable Values first, then inline fallbacks, then generated defaults.
	// Conditions and repeats are resolved in the same pass, as the send does it.
	const fillVariables = (content: string, output: 'html' | 'text'): string => {
		const labels: Record<string, string> = {};
		for (const v of variables?.value ?? []) labels[v.key] = v.label;
		return resolveSendRegions(content, regionValues(), (segment, item) =>
			fillPreviewVariables(segment, { values: previewValues.value, labels, output, item })
		);
	};

	/** The preview values, which are all text, with the lists that repeats iterate as lists. */
	const regionValues = (): Record<string, unknown> => {
		const values = previewConditionValues(previewValues.value, variableType.value);
		for (const { content } of canvasBlocks.value) {
			const { variable } = content.repeat ?? {};
			const text = variable && values[variable];
			if (!variable || typeof text !== 'string') continue;
			try {
				const list: unknown = JSON.parse(text);
				if (Array.isArray(list)) values[variable] = list;
			} catch {
				// Not a list, so the Block repeats zero times; the render warns about it.
			}
		}
		return values;
	};

	// Generate HTML from blocks (synchronous)
	const generateEmailHtml = (darkMode = false): string => {
		const opts = buildRenderOptions(darkMode);
		const warnings: string[] = [];
		opts.onWarning = (msg: string) => warnings.push(msg);

		const html = renderEmailHtml(previewBlocks(), opts);
		// The render leaves repeats to the send, so it says nothing about a list that
		// is missing, is none or is cut.
		if (canvasBlocks.value.some(({ content }) => content.repeat)) {
			resolveBlockLogic(canvasBlocks.value, previewValues.value, opts.onWarning);
		}
		renderWarnings.value = warnings;
		return withSentParts(fillVariables(html, 'html'), {
			layout: {
				width: opts.baseWidth || theme.value.baseWidth,
				fontFamily: theme.value.fontFamily,
				backgroundColor: plainColor(theme.value.backgroundColor) ?? '',
			},
			language: opts.lang ?? undefined,
			showViewInBrowser: showViewInBrowser?.value ?? false,
			showFooter: showMandatoryUnsubscribeFooter.value,
			senderAddress: senderAddress?.value,
		});
	};

	/** The text footer of the body that goes out, which may print the address itself. */
	const plainTextFooter = computed(() => {
		if (!showMandatoryUnsubscribeFooter.value) return '';
		const body = plainTextOverride?.value?.trim() || plainText.value;
		const address = senderAddress?.value;
		const site = (assetBaseUrl?.value ?? '').replace(/\/+$/, '');
		return footerText({
			unsubscribeUrl: `${site}/unsubscribe`,
			preferenceUrl: `${site}/preferences`,
			language: renderOptions?.value?.lang ?? language?.value,
			senderAddress: textPrintsAddress(body, address) ? undefined : address,
		});
	});

	// Generate plain text from blocks. Variables are filled for the preview, but
	// a caller seeding a manual override wants the raw `{{token}}` body — the
	// stored override is personalized per recipient at send time, so freezing a
	// preview value into it would ship the same name to everyone. The same goes
	// for blocks a preview value shows or hides: each send decides about them, so
	// the seed holds every block.
	const renderPlainTextSource = (raw: string): string => {
		const decided = canvasBlocks.value.some(({ content }) => content.condition || content.repeat);
		if (!decided) return raw;
		return renderPlainTextOfEveryBlock(canvasBlocks.value);
	};

	const renderRawPlainText = (): string => renderPlainText(previewBlocks(), buildRenderOptions());

	const generatePlainText = (options?: { fillVariables?: boolean }): string => {
		const raw = renderRawPlainText();
		return options?.fillVariables === false ? renderPlainTextSource(raw) : fillPlainText(raw);
	};

	// Trimmed as the send does: a Block left out at either end leaves its blank line.
	const fillPlainText = (raw: string): string => fillVariables(raw, 'text').trim();

	// Validate the Blocks once per content change. Health scoring validates
	// with level 'soft'; the level only changes `valid`, never the issue list, so
	// the same issues feed both the Validation tab and the accessibility score.
	const validateContent = () => {
		try {
			contentValidationIssues = validateBlocks(canvasBlocks.value, {
				accessibilityAudit: true,
			}).issues;
		} catch {
			contentValidationIssues = undefined;
		}
		validationIssues.value = contentValidationIssues ?? [];
	};

	// Analyze the current HTML: one analyzeEmail pass, shared with health scoring.
	const analyzeHtml = () => {
		const html = generatedHtml.value;
		if (!html) {
			emailAnalysis.value = null;
			healthScore.value = null;
			return;
		}

		let analysis: EmailAnalysis | null;
		try {
			analysis = analyzeEmail(html);
		} catch {
			analysis = null;
		}
		emailAnalysis.value = analysis;

		try {
			healthScore.value = getEmailHealthScore(canvasBlocks.value, html, undefined, {
				analysis: analysis ?? undefined,
				validationIssues: contentValidationIssues,
			});
		} catch {
			healthScore.value = null;
		}
	};

	// Run analysis on current HTML
	const runAnalysis = () => {
		if (!generatedHtml.value) {
			emailAnalysis.value = null;
			healthScore.value = null;
			validationIssues.value = [];
			return;
		}
		validateContent();
		analyzeHtml();
	};

	// The diff compares consecutive renders, but only the diff panel reads it, so
	// it is derived from the current pair on request. `diffEmails` reports two
	// equal strings as identical, so the cheap string check answers whether a
	// diff is worth offering without computing one.
	const htmlChanged = computed(
		() =>
			!!previousHtml.value && !!generatedHtml.value && previousHtml.value !== generatedHtml.value
	);
	const emailDiff = computed<EmailDiff | null>(() => {
		if (!diffRequested.value || !previousHtml.value || !generatedHtml.value) return null;
		try {
			return diffEmails(previousHtml.value, generatedHtml.value);
		} catch {
			return null;
		}
	});

	// HTML and its analysis, keeping the previous render as the diff baseline.
	// Shared by the dark-mode path, which changes nothing else.
	const renderHtml = ({ sentHtmlIsCurrent = false } = {}) => {
		previousHtml.value = generatedHtml.value;
		const dark = previewDarkMode.value;
		if (dark && !sentHtmlIsCurrent) sentHtml.value = generateEmailHtml();
		generatedHtml.value = generateEmailHtml(dark);
		if (!dark) sentHtml.value = generatedHtml.value;
		analyzeHtml();
	};

	// Regenerate the preview artifacts from the current canvas + render options.
	// Shared by the toggle, the render-options watch, and host-driven re-renders
	// so each content change produces a complete, consistent preview. Plain text
	// is rendered once and the substituted copy derived from it.
	const regenerate = () => {
		leftOutBlocks.value = countLeftOut(canvasBlocks.value, regionValues());
		const rawPlainText = renderRawPlainText();
		plainTextSource.value = renderPlainTextSource(rawPlainText);
		plainText.value = fillPlainText(rawPlainText);
		validateContent();
		renderedDark = previewDarkMode.value;
		renderHtml();
	};

	// A dark-mode change leaves the email as sent alone. Any other call follows a
	// change of what the email holds.
	const regenerateHtml = () => {
		const sentHtmlIsCurrent = previewDarkMode.value !== renderedDark && !!sentHtml.value;
		renderedDark = previewDarkMode.value;
		renderHtml({ sentHtmlIsCurrent });
	};

	// Toggle preview mode
	const togglePreviewMode = () => {
		if (previewMode.value === 'edit') {
			previewMode.value = 'preview';
			regenerate();
		} else {
			previewMode.value = 'edit';
			diffRequested.value = false;
			showsEveryBlock.value = false;
		}
	};

	// Toggle dark mode preview
	const toggleDarkModePreview = () => {
		previewDarkMode.value = !previewDarkMode.value;
		if (previewMode.value !== 'edit') regenerateHtml();
	};

	// An example value edited while the preview is open shows at once. Only
	// the examples: a render option change re-renders through the watch below.
	watch(exampleValues, (next, previous) => {
		if (previewMode.value === 'edit') return;
		if (JSON.stringify(next) !== JSON.stringify(previous)) regenerate();
	});

	watch(showsEveryBlock, () => {
		if (previewMode.value !== 'edit') regenerate();
	});

	// Re-render when render options change while in preview mode
	if (renderOptions) {
		watch(
			renderOptions,
			() => {
				if (previewMode.value !== 'edit') regenerate();
			},
			{ deep: true }
		);
	}

	return {
		previewMode,
		previewDevice,
		previewDarkMode,
		generatedHtml,
		sentHtml,
		isGeneratingHtml,
		plainText,
		plainTextSource,
		plainTextFooter,
		previewValues,
		leftOutBlocks,
		showsEveryBlock,
		renderWarnings,
		emailAnalysis,
		healthScore,
		validationIssues,
		emailDiff,
		diffRequested,
		htmlChanged,
		generateEmailHtml,
		generatePlainText,
		runAnalysis,
		regenerate,
		regenerateHtml,
		togglePreviewMode,
		toggleDarkModePreview,
	};
}
