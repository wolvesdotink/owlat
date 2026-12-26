import { describe, expect, it } from 'vitest';
import caniemail from '../../generated/caniemail-data.json';
import { latestSupport } from '../../caniemailSupport';
import {
	emailClientColumnName,
	emailClientFamilies,
	emailClients,
	emailOpenShareColumns,
} from '../clients';
import { emailOpenShares } from '../openShares';

type Stats = Record<string, Record<string, Record<string, string>>>;
const features = caniemail.data as unknown as Array<{ stats: Stats }>;

describe('the list of mail clients', () => {
	it('names every client once, in a family that has clients', () => {
		const ids = emailClients.map((client) => client.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect([...new Set(emailClients.map((client) => client.family))].sort()).toEqual(
			Object.keys(emailClientFamilies).sort()
		);
	});

	// Below half, most of what a preview shows for the client would be a guess.
	it.each(emailClients.map((client) => [client.id, client] as const))(
		'%s: Can I Email has tested most features in it',
		(_id, client) => {
			const tested = features.filter(({ stats }) =>
				client.canIEmail.some(([family, platform]) => {
					const code = latestSupport(stats[family]?.[platform] ?? {});
					return code !== null && code !== 'u';
				})
			);
			expect(tested.length).toBeGreaterThan(features.length / 2);
		}
	);

	it('weighs only shares of clients with compatibility data', () => {
		expect(emailOpenShareColumns.map(({ percent }) => percent)).toContain(emailOpenShares.apple);
		for (const { columns } of emailOpenShareColumns) expect(columns.length).toBeGreaterThan(0);
		const total = Object.values(emailOpenShares).reduce((sum, share) => sum + share, 0);
		expect(total).toBeLessThanOrEqual(100);
	});

	it('names a column after all of its clients', () => {
		expect(emailClientColumnName('gmailApp')).toBe('Gmail (iOS), Gmail (Android)');
	});
});
