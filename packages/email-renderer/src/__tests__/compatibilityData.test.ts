import { describe, expect, it } from 'vitest';
import caniemail from '@owlat/shared/caniemailData';
import { latestSupport } from '@owlat/shared/caniemailSupport';
import type { BlockType, ClientSupport, SupportLevel } from '@owlat/shared';
import '../blocks';
import { moduleFor, registeredBlockTypes } from '../blocks/_registry';

/**
 * What the builder tells authors about mail clients, held to the Can I Email
 * snapshot. A level may differ only where `canIEmailDifferences` says why.
 */

const OUTLOOK_COM = [['outlook', 'outlook-com']] as const;
const COLUMNS: Record<keyof ClientSupport, ReadonlyArray<readonly [string, string]>> = {
	gmail: [['gmail', 'desktop-webmail']],
	gmailApp: [
		['gmail', 'ios'],
		['gmail', 'android'],
	],
	outlookDesktop: [['outlook', 'windows']],
	outlook365: OUTLOOK_COM,
	outlookNew: OUTLOOK_COM,
	outlookMac: [['outlook', 'macos']],
	appleMail: [['apple-mail', 'macos']],
	iosMail: [['apple-mail', 'ios']],
	yahooMail: [
		['yahoo', 'desktop-webmail'],
		['yahoo', 'ios'],
		['yahoo', 'android'],
	],
	samsungMail: [['samsung-email', 'android']],
	thunderbird: [
		['thunderbird', 'macos'],
		['thunderbird', 'windows'],
	],
	protonMail: [
		['protonmail', 'desktop-webmail'],
		['protonmail', 'ios'],
		['protonmail', 'android'],
	],
};
const CLIENTS = Object.keys(COLUMNS) as (keyof ClientSupport)[];

type Stats = Record<string, Record<string, Record<string, string>>>;
const stats = new Map(
	(caniemail.data as Array<{ slug: string; stats: Stats }>).map((entry) => [
		entry.slug,
		entry.stats,
	])
);

/** The level the data gives, or null where Can I Email has not tested the client. */
const levelInData = (slug: string, client: keyof ClientSupport): SupportLevel | null => {
	const codes = COLUMNS[client].flatMap(([family, platform]) => {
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
		const differing = CLIENTS.filter((client) => {
			const expected = levelInData(feature.canIEmailSlug!, client);
			const claimed = feature.support[client] === 'buggy' ? 'partial' : feature.support[client];
			return expected !== null && claimed !== expected;
		});
		expect(differing.sort()).toEqual(Object.keys(feature.canIEmailDifferences ?? {}).sort());
	});
});
