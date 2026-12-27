/** Reading the custom property values an email uses, page by page. */
import { convexTest } from 'convex-test';
import { describe, expect, it, vi } from 'vitest';
import schema from '../../schema';
import type { Id } from '../../_generated/dataModel';
import { createTestContact } from '../../__tests__/factories';
import { loadPropertyValues } from '../personalizationValues';

const modules = {
	...import.meta.glob('../../_generated/*.*s'),
	'../../contacts/properties.ts': () => import('../properties'),
	'../../contacts/propertyValues.ts': () => import('../propertyValues'),
};

/** Contacts with a value for `_plan` and for `gone`, a property being deleted. */
async function setup(contacts: number) {
	const t = convexTest(schema, modules);
	const contactIds = await t.run(async (ctx) => {
		const now = Date.now();
		const plan = { key: '_plan', label: 'Plan', type: 'string' as const, createdAt: now };
		const properties = [
			await ctx.db.insert('contactProperties', plan),
			await ctx.db.insert('contactProperties', { ...plan, key: 'gone', deletionRequestedAt: now }),
		];
		const ids: Id<'contacts'>[] = [];
		for (let i = 0; i < contacts; i++) {
			const contactId = await ctx.db.insert('contacts', createTestContact());
			ids.push(contactId);
			for (const propertyId of properties) {
				await ctx.db.insert('contactPropertyValues', {
					contactId,
					propertyId,
					value: `value ${i}`,
					createdAt: now,
					updatedAt: now,
				});
			}
		}
		return ids;
	});
	const runQuery = vi.fn(t.query);
	const load = (htmlContent: string) =>
		loadPropertyValues({ runQuery } as never, { subject: 'Hi', htmlContent }, contactIds);
	return { contactIds, runQuery, load };
}

describe('loadPropertyValues', () => {
	it('reads nothing for an email with the built-in variables only', async () => {
		const { load, runQuery } = await setup(1);
		expect((await load('{{firstName}} {{email}} {{unsubscribe_link}}')).size).toBe(0);
		expect(runQuery).not.toHaveBeenCalled();
	});

	it('gives every contact of a page its own value, in queries of 500 reads', async () => {
		const { contactIds, load, runQuery } = await setup(501);
		const values = await load('<img alt="{{_plan|&#39;none&#39;}}">{{gone}}{{unknown}}');
		expect(values.size).toBe(501);
		expect(values.get(contactIds[0]!)).toEqual([{ key: '_plan', value: 'value 0' }]);
		expect(values.get(contactIds[500]!)).toEqual([{ key: '_plan', value: 'value 500' }]);
		// The property definitions once, then 500 contacts and 1.
		expect(runQuery).toHaveBeenCalledTimes(3);
	});
});
