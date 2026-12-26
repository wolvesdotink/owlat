import type { EmailClientColumn } from './clients';

export type SupportLevel = 'full' | 'partial' | 'none' | 'buggy';

/**
 * Degradation impact classification for unsupported features.
 */
export type DegradationImpact = 'visual' | 'functional' | 'hidden';

/** How well each column of the client list (`./clients.ts`) supports something. */
export type ClientSupport = Record<EmailClientColumn, SupportLevel>;

/**
 * Actionable fix suggestion that the builder UI can act on.
 */
export interface CompatibilityFix {
	action: 'set-fallback' | 'remove-property' | 'replace-value' | 'add-property';
	property: string;
	suggestedValue?: string;
	description: string;
}

export interface FeatureCompatibility {
	feature: string;
	description: string;
	support: ClientSupport;
	fallback: string;
	owlatHandled: boolean;
	/** Impact when feature is unsupported */
	degradationImpact?: DegradationImpact;
	/** The Can I Email feature `support` is checked against */
	canIEmailSlug?: string;
	/**
	 * Why `support` differs from Can I Email for a client, such as a fallback
	 * Owlat renders or a value it never writes.
	 */
	canIEmailDifferences?: Partial<Record<keyof ClientSupport, string>>;
}

/**
 * Per-property compatibility data for fine-grained builder UI hints.
 * Declared inside a Block module under `compatibility.properties` — the
 * owning block type is implied by the module and never stored on the entry.
 */
export interface PropertyCompatibility {
	property: string;
	description: string;
	support: ClientSupport;
	severity: 'critical' | 'warning' | 'info';
	recommendation: string;
	owlatHandled: boolean;
	/** Impact when property is unsupported */
	degradationImpact?: DegradationImpact;
	/** Actionable fix suggestions for the builder UI */
	fixes?: CompatibilityFix[];
}

/**
 * Result of a block-level composite compatibility assessment.
 */
export interface BlockCompatibilityScore {
	/** Overall score (0-100, higher = more compatible) */
	score: number;
	/** Clients with full support for the block's configuration */
	fullSupportClients: (keyof ClientSupport)[];
	/** Clients with partial or buggy support */
	partialSupportClients: (keyof ClientSupport)[];
	/** Critical issues that may hide content or break functionality */
	criticalIssues: string[];
}
