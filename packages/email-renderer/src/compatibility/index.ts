/**
 * Compatibility surface for `@owlat/email-renderer` — scoring.
 * Per-block data lives in Block modules; this surface reads through the
 * Compatibility walker.
 */

export {
	getBlockCompatibility,
	getPropertyCompatibility,
	scoreBlockCompatibility,
} from './scoring';

export { featuresFor, propertiesFor } from './walker';
