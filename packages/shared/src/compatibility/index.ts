/**
 * Compatibility surface in `@owlat/shared`: the list of mail clients and the
 * types of the per-block compatibility data. That data lives in the Block
 * modules of `@owlat/email-renderer`, next to the scoring.
 */

export type {
	SupportLevel,
	DegradationImpact,
	ClientSupport,
	CompatibilityFix,
	FeatureCompatibility,
	PropertyCompatibility,
	BlockCompatibilityScore,
} from './types';

export {
	emailClients,
	emailClientFamilies,
	emailClientColumns,
	emailClientColumnName,
	emailOpenShareColumns,
	fullSupport,
} from './clients';
export { emailOpenShares, emailOpenSharesSource } from './openShares';
export type { EmailOpenShare } from './openShares';
export type {
	EmailClientColumn,
	EmailClientFamily,
	EmailClientInfo,
	EmailClientSimulator,
	EmailPlatform,
} from './clients';
