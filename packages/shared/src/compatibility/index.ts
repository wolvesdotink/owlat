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
	emailOpenShares,
	emailOpenShareColumns,
	emailOpenSharesSource,
	fullSupport,
} from './clients';
export type {
	EmailClientColumn,
	EmailClientFamily,
	EmailClientInfo,
	EmailClientSimulator,
	EmailOpenShare,
	EmailPlatform,
} from './clients';
