/**
 * Compatibility scoring — runs against the per-block data the walker collects
 * from registered Block modules and the client list in `@owlat/shared`.
 */

import type {
	BlockType,
	ClientSupport,
	FeatureCompatibility,
	PropertyCompatibility,
	BlockCompatibilityScore,
} from '@owlat/shared';
import { emailClientColumnName, emailClientColumns, emailOpenShareColumns } from '@owlat/shared';
import { featuresFor, propertiesFor } from './walker';

/** Feature compatibility for a block type, as its Block module declares it. */
export const getBlockCompatibility = (blockType: BlockType): readonly FeatureCompatibility[] =>
	featuresFor(blockType);

/** Per-property compatibility for a block type, optionally filtered by property. */
export const getPropertyCompatibility = (
	blockType: BlockType,
	property?: string
): readonly PropertyCompatibility[] => {
	const all = propertiesFor(blockType);
	return property ? all.filter((p) => p.property === property) : all;
};

/**
 * Score a block's configuration against every client. Examines both block-level
 * features and the property-level entries for properties actually present in
 * `properties`. The score is the share of email opens (`emailOpenShares`) in
 * clients that show the block as designed; one that shows it with a difference
 * counts 70%, one where something stops working or disappears counts nothing.
 */
export const scoreBlockCompatibility = (
	blockType: BlockType,
	properties: Record<string, unknown>
): BlockCompatibilityScore => {
	const fullSupportClients: (keyof ClientSupport)[] = [];
	const partialSupportClients: (keyof ClientSupport)[] = [];
	const criticalIssues: string[] = [];

	const features = featuresFor(blockType);
	const usedProperties = propertiesFor(blockType).filter(
		(p) => properties[p.property] !== undefined
	);

	for (const client of emailClientColumns) {
		let hasCritical = false;
		let hasPartial = false;

		for (const feat of features) {
			const level = feat.support[client];
			if (level === 'none') {
				if (feat.degradationImpact === 'functional' || feat.degradationImpact === 'hidden') {
					hasCritical = true;
					criticalIssues.push(
						`${emailClientColumnName(client)}: ${feat.feature} — ${feat.fallback}`
					);
				} else {
					hasPartial = true;
				}
			} else if (level === 'partial' || level === 'buggy') {
				hasPartial = true;
			}
		}

		for (const prop of usedProperties) {
			const level = prop.support[client];
			if (level === 'none' && prop.severity === 'critical') {
				hasCritical = true;
				criticalIssues.push(
					`${emailClientColumnName(client)}: ${prop.property} — ${prop.recommendation}`
				);
			} else if (level !== 'full') {
				hasPartial = true;
			}
		}

		if (!hasCritical && !hasPartial) {
			fullSupportClients.push(client);
		} else if (!hasCritical) {
			partialSupportClients.push(client);
		}
	}

	// A share that covers several clients counts as the weakest of them shows the
	// block, because its source does not say how the opens split between them.
	let score = 0;
	let totalShare = 0;
	for (const { percent, columns } of emailOpenShareColumns) {
		totalShare += percent;
		if (columns.every((client) => fullSupportClients.includes(client))) {
			score += percent;
		} else if (
			columns.every(
				(client) => fullSupportClients.includes(client) || partialSupportClients.includes(client)
			)
		) {
			score += percent * 0.7;
		}
	}

	return {
		score: Math.round((score / totalShare) * 100),
		fullSupportClients,
		partialSupportClients,
		criticalIssues: [...new Set(criticalIssues)],
	};
};
