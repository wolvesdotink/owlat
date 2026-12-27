export {
	renderEmailHtml,
	renderBlockFragment,
	renderCanvasBlock,
	canvasBlockStyles,
	DEFAULT_THEME,
} from './renderer';
export { buildRenderOptions } from './renderOptions';
export type {
	EmailRenderSource,
	OrganizationRenderSettings,
	RenderOptionExtras,
} from './renderOptions';
export { diffEmails } from './diff';
export type { EmailDiff, EmailDiffChange } from './diff';
export { diffTemplateVersions } from './templateDiff';
export type {
	BlockChange,
	FieldChange,
	MetaChange,
	TemplateDiff,
	TemplateDiffSide,
} from './templateDiff';
export { analyzeEmail, suggestOptimizations } from './analyzer';
export { getEmailHealthScore } from './emailHealthScore';
export { emailLinkColor } from './styles';
export { applyThemeDefaults } from './blocks/_theme';
export { blockEmphasis, innerHeadingFont } from './blocks/text';
export { forceColorScheme } from './simulators/colorScheme';
export { progressLabelColor } from './blocks/progressBar';
export { socialIconUrl, socialTextColor } from './blocks/social';
export { spacerPadding } from './blocks/spacer';
export {
	renderPlainText,
	renderPlainTextOfEveryBlock,
	resolvePlainText,
	hasPlainTextOverride,
} from './plaintext';
export { resolveBlockLogic } from './blockLogic';
export { renderDraftBodies } from './draftBodies';
export type { DraftBodies, DraftBodySource, RenderDraftBodiesOptions } from './draftBodies';
export { validateBlocks, ValidationError } from './validator';
export { getContrastRatio } from './validators';
export { plainColor } from './styles';
export { inlineCss } from './inliner';
export {
	registerBlock,
	unregisterBlock,
	getRegisteredBlocks,
	finalizeRegistry,
	isRegistryFinalized,
} from './blocks';
export type { BlockRenderer } from './blocks';
export {
	registerBlockModule,
	finalizeBlockRegistry,
	isBlockRegistryFrozen,
	moduleFor,
	registeredBlockTypes,
} from './blocks/_registry';
export type {
	BlockModule,
	BlockOf,
	ContentOf,
	Placement,
	RenderArgs,
	PlainArgs,
	ValidateArgs,
	HtmlWalk,
	PlaintextWalk,
} from './blocks/_module';
export {
	simulateClient,
	registerClientSimulator,
	unregisterClientSimulator,
	clientSimulators,
} from './simulators';
export type { ClientSimulator } from './simulators';
export type {
	BlockChangeKind,
	BlockFrame,
	RenderOptions,
	RenderContext,
	TargetClient,
	ValidationLevel,
	EmailHealthScore,
	EmailHealthRecommendation,
	GmailAnnotations,
	GmailDiscountOffer,
	GmailPromotionCard,
} from './types';
export type { EmailAnalysis, EmailSizeBreakdown, OptimizationSuggestion } from './analyzer';
export type { ValidationIssue, ValidateOptions } from './validator';
export {
	escapeHtml,
	escapeAttr,
	escapeCss,
	sanitizeUrl,
	sanitizeCss,
	sanitizeRawHtml,
	sanitizeEditorHtml,
} from './sanitize';

// Compatibility — per-block data owned by Block modules, surfaced via the
// Compatibility walker. Client metadata lives in @owlat/shared.
export {
	getBlockCompatibility,
	getPropertyCompatibility,
	scoreBlockCompatibility,
	featuresFor,
	propertiesFor,
} from './compatibility';
