import { describe, expect, it } from 'vitest';
import caniemail from '@owlat/shared/caniemailData';
import { latestSupport } from '@owlat/shared/caniemailSupport';
import {
	emailClientColumns,
	emailClients,
	type BlockType,
	type EmailClientColumn,
	type SupportLevel,
} from '@owlat/shared';
import '../blocks';
import { moduleFor, registeredBlockTypes } from '../blocks/_registry';

/**
 * What the builder tells authors about mail clients, held to the Can I Email
 * snapshot. A level may differ only where `canIEmailDifferences` says why.
 */

type Stats = Record<string, Record<string, Record<string, string>>>;
const stats = new Map(
	(caniemail.data as Array<{ slug: string; stats: Stats }>).map((entry) => [
		entry.slug,
		entry.stats,
	])
);

/** The level the data gives, or null where Can I Email has not tested the client. */
const levelInData = (slug: string, column: EmailClientColumn): SupportLevel | null => {
	const tested = emailClients.filter((client) => client.support === column);
	const codes = tested
		.flatMap((client) => client.canIEmail)
		.flatMap(([family, platform]) => {
			const code = latestSupport(stats.get(slug)?.[family]?.[platform] ?? {});
			return code && code !== 'u' ? [code] : [];
		});
	if (codes.length === 0) return null;
	if (codes.every((code) => code === 'y')) return 'full';
	return codes.every((code) => code === 'n') ? 'none' : 'partial';
};

const features = registeredBlockTypes().flatMap((type) =>
	(moduleFor(type as BlockType)?.compatibility?.features ?? [])
		.filter((feature) => feature.canIEmailSlug)
		.map((feature) => [`${type}: ${feature.feature}`, feature] as const)
);

describe('block compatibility metadata and Can I Email', () => {
	it('names where the snapshot comes from and when it was updated', () => {
		expect(caniemail.last_update_date).toMatch(/^\d{4}-\d{2}-\d{2}/);
		expect(features.length).toBeGreaterThan(20);
	});

	it.each(features)('%s', (_name, feature) => {
		expect(stats.has(feature.canIEmailSlug!)).toBe(true);
		const differing = emailClientColumns.filter((client) => {
			const expected = levelInData(feature.canIEmailSlug!, client);
			const claimed = feature.support[client] === 'buggy' ? 'partial' : feature.support[client];
			return expected !== null && claimed !== expected;
		});
		expect(differing.sort()).toEqual(Object.keys(feature.canIEmailDifferences ?? {}).sort());
	});
});
