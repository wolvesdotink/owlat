import { describe, expect, it } from 'vitest';
import { parseGmailFiltersXml } from '../gmailFilterImport';

function feed(...entries: string[]): string {
	return `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>
	<title>Mail Filters</title>
	${entries.join('\n')}
</feed>`;
}

function entry(properties: Record<string, string>): string {
	const lines = Object.entries(properties)
		.map(([name, value]) => `\t\t<apps:property name='${name}' value='${value}'/>`)
		.join('\n');
	return `\t<entry>\n\t\t<category term='filter'></category>\n${lines}\n\t</entry>`;
}

describe('parseGmailFiltersXml', () => {
	it('translates a sender rule with a label and an archive', () => {
		const plan = parseGmailFiltersXml(
			feed(
				entry({
					from: 'billing@stripe.com',
					label: 'Money/Receipts',
					shouldArchive: 'true',
					shouldMarkAsRead: 'true',
				})
			)
		);
		expect(plan.untranslated).toEqual([]);
		expect(plan.filters).toHaveLength(1);
		expect(plan.filters[0]?.conditions).toEqual([
			{ field: 'from', op: 'contains', value: 'billing@stripe.com' },
		]);
		expect(plan.filters[0]?.actions).toEqual([
			{ type: 'addLabel', labelName: 'Money/Receipts' },
			{ type: 'moveToFolder', folderRole: 'archive' },
			{ type: 'markRead' },
		]);
	});

	it('names a filter after what it matches, since Gmail rules have no name', () => {
		const plan = parseGmailFiltersXml(feed(entry({ from: 'a@b.io', label: 'X' })));
		expect(plan.filters[0]?.name).toBe('from: a@b.io');
	});

	it('maps every criterion Owlat has a field for', () => {
		const plan = parseGmailFiltersXml(
			feed(
				entry({
					to: 'me+lists@x.io',
					subject: 'Invoice',
					hasTheWord: 'overdue',
					doesNotHaveTheWord: 'draft',
					hasAttachment: 'true',
					label: 'Bills',
				})
			)
		);
		expect(plan.filters[0]?.conditions).toEqual([
			{ field: 'to', op: 'contains', value: 'me+lists@x.io' },
			{ field: 'subject', op: 'contains', value: 'Invoice' },
			{ field: 'body', op: 'contains', value: 'overdue' },
			{ field: 'body', op: 'notContains', value: 'draft' },
			{ field: 'hasAttachment', op: 'isTrue' },
		]);
	});

	it('maps trash, spam and star', () => {
		const plan = parseGmailFiltersXml(
			feed(entry({ from: 'spam@x.io', shouldTrash: 'true', shouldStar: 'true' }))
		);
		expect(plan.filters[0]?.actions).toEqual([
			{ type: 'moveToFolder', folderRole: 'trash' },
			{ type: 'markFlagged' },
		]);
	});

	it('ignores a Gmail boolean that is not true', () => {
		const plan = parseGmailFiltersXml(
			feed(entry({ from: 'a@b.io', shouldArchive: 'false', label: 'Keep' }))
		);
		expect(plan.filters[0]?.actions).toEqual([{ type: 'addLabel', labelName: 'Keep' }]);
	});

	it('decodes XML entities in criteria and labels', () => {
		const plan = parseGmailFiltersXml(
			feed(entry({ subject: 'R&amp;D &quot;news&quot;', label: 'R&amp;D' }))
		);
		expect(plan.filters[0]?.conditions[0]?.value).toBe('R&D "news"');
		expect(plan.filters[0]?.actions[0]?.labelName).toBe('R&D');
	});

	it('reports a rule whose only action Owlat cannot honour', () => {
		const plan = parseGmailFiltersXml(feed(entry({ from: 'a@b.io', forwardTo: 'elsewhere@x.io' })));
		expect(plan.filters).toEqual([]);
		expect(plan.untranslated).toEqual([
			{
				description: 'from: a@b.io',
				reasonKey: 'shared.gmailFilterImport.reason.unsupportedAction',
			},
		]);
	});

	it.each([
		['Sender@Example.com', { field: 'from', op: 'equals', value: 'sender@example.com' }],
		['example.com', { field: 'from', op: 'domainIs', value: 'example.com' }],
		['@example.com', { field: 'from', op: 'domainIs', value: 'example.com' }],
		['*@example.com', { field: 'from', op: 'domainIs', value: 'example.com' }],
	])('takes over "Never send it to Spam" for %s', (from, condition) => {
		const plan = parseGmailFiltersXml(feed(entry({ from, shouldNeverSpam: 'true' })));
		expect(plan).toEqual({
			filters: [
				{
					// The name the reader gives the same rule, so neither adds a second one.
					name: `Never spam: ${condition.value}`,
					conditions: [condition],
					actions: [{ type: 'neverSpam' }],
				},
			],
			untranslated: [],
		});
	});

	it('keeps the rest of a never-spam filter as it is, with its other criteria on both', () => {
		const plan = parseGmailFiltersXml(
			feed(
				entry({ from: 'example.com', subject: 'Invoice', label: 'Bills', shouldNeverSpam: 'true' })
			)
		);
		const invoice = { field: 'subject', op: 'contains', value: 'Invoice' };
		expect(plan.filters).toEqual([
			{
				name: 'Never spam: from: example.com, subject: Invoice',
				conditions: [{ field: 'from', op: 'domainIs', value: 'example.com' }, invoice],
				actions: [{ type: 'neverSpam' }],
			},
			{
				name: 'from: example.com, subject: Invoice',
				conditions: [{ field: 'from', op: 'contains', value: 'example.com' }, invoice],
				actions: [{ type: 'addLabel', labelName: 'Bills' }],
			},
		]);
		expect(plan.untranslated).toEqual([]);
	});

	it('reports a never-spam filter that names no one sender, and still brings its label', () => {
		const plan = parseGmailFiltersXml(
			feed(
				entry({ from: 'gmail.com', shouldNeverSpam: 'true' }),
				entry({ from: 'a@example.com OR b@example.com', shouldNeverSpam: 'true' }),
				entry({ subject: 'Invoice', label: 'Bills', shouldNeverSpam: 'true' })
			)
		);
		expect(plan.filters.map((filter) => filter.actions)).toEqual([
			[{ type: 'addLabel', labelName: 'Bills' }],
		]);
		expect(plan.untranslated.map((rule) => rule.reasonKey)).toEqual(
			Array(3).fill('shared.gmailFilterImport.reason.neverSpamSender')
		);
	});

	it('trusts no more mail than a never-spam filter with a size or an excluded word did', () => {
		const sender = { from: 'example.com', shouldNeverSpam: 'true' };
		const plan = parseGmailFiltersXml(
			feed(
				entry({ ...sender, size: '1048576', sizeOperator: 's_sl' }),
				entry({ ...sender, 'hasTheWord:list': 'news.example.com' }),
				entry({ ...sender, doesNotHaveTheWord: 'unsubscribe', label: 'Bills' })
			)
		);
		expect(plan.filters.map((filter) => filter.actions)).toEqual([
			[{ type: 'addLabel', labelName: 'Bills' }],
		]);
		expect(plan.untranslated.map((rule) => rule.reasonKey)).toEqual(
			Array(3).fill('shared.gmailFilterImport.reason.neverSpamCriteria')
		);
		// An operator without a size limits nothing.
		expect(
			parseGmailFiltersXml(feed(entry({ ...sender, sizeOperator: 's_sl', sizeUnit: 's_smb' })))
		).toMatchObject({ filters: [{ actions: [{ type: 'neverSpam' }] }], untranslated: [] });
	});

	it.each(['-alice@example.com', '-example.com', '-*@example.com'])(
		'does not trust the sender a never-spam filter excludes: %s',
		(from) => {
			const plan = parseGmailFiltersXml(feed(entry({ from, shouldNeverSpam: 'true' })));
			expect(plan.filters).toEqual([]);
			expect(plan.untranslated[0]?.reasonKey).toBe(
				'shared.gmailFilterImport.reason.neverSpamSender'
			);
		}
	);

	it.each([
		['a@example.com OR b@example.com', ['a@example.com', 'b@example.com']],
		['(a@example.com  OR  b@example.com)', ['a@example.com', 'b@example.com']],
		['{a@example.com b@example.com}', ['a@example.com', 'b@example.com']],
		['&quot;Ann Lee&quot; OR *@example.com', ['Ann Lee', '*@example.com']],
	])('brings the alternatives of %s as an "any" rule', (from, values) => {
		const plan = parseGmailFiltersXml(feed(entry({ from, label: 'Team' })));
		expect(plan.untranslated).toEqual([]);
		expect(plan.filters).toMatchObject([
			{
				matchType: 'any',
				conditions: values.map((value) => ({ field: 'from', op: 'contains', value })),
				actions: [{ type: 'addLabel', labelName: 'Team' }],
			},
		]);
	});

	it('excludes each of the alternatives a filter leaves out', () => {
		const plan = parseGmailFiltersXml(
			feed(entry({ from: 'a@example.com', doesNotHaveTheWord: 'draft OR test', label: 'Team' }))
		);
		expect(plan.filters).toEqual([
			{
				name: 'from: a@example.com, doesNotHaveTheWord: draft OR test',
				conditions: [
					{ field: 'from', op: 'contains', value: 'a@example.com' },
					{ field: 'body', op: 'notContains', value: 'draft' },
					{ field: 'body', op: 'notContains', value: 'test' },
				],
				actions: [{ type: 'addLabel', labelName: 'Team' }],
			},
		]);
	});

	it.each<Record<string, string>>([
		{ from: 'a@example.com OR b@example.com', subject: 'Invoice' },
		{ subject: 'Invoice', hasTheWord: 'paid OR due' },
		{ from: 'a@example.com OR b@example.com', hasAttachment: 'true' },
		{ from: 'a@example.com OR b@example.com', doesNotHaveTheWord: 'draft' },
		{ subject: 'Invoice paid OR due' },
		{ from: '-(a@example.com OR b@example.com)' },
		{ from: 'a@example.com OR -b@example.com' },
		{ hasTheWord: 'from:a@example.com OR to:b@example.com' },
		{ hasTheWord: '(a OR b) (c OR d)' },
		{ hasTheWord: 'a OR' },
	])('reports alternatives one rule cannot hold: %o', (criteria) => {
		const plan = parseGmailFiltersXml(feed(entry({ ...criteria, label: 'Team' })));
		expect(plan.filters).toEqual([]);
		expect(plan.untranslated.map((rule) => rule.reasonKey)).toEqual([
			'shared.gmailFilterImport.reason.alternatives',
		]);
	});

	it('takes "or" inside a word or in small letters as text', () => {
		const plan = parseGmailFiltersXml(feed(entry({ subject: 'ORDER this or that', label: 'X' })));
		expect(plan.filters[0]?.conditions).toEqual([
			{ field: 'subject', op: 'contains', value: 'ORDER this or that' },
		]);
		expect(plan.filters[0]).not.toHaveProperty('matchType');
	});

	it('reports a rule whose only criterion Owlat cannot express', () => {
		const plan = parseGmailFiltersXml(
			feed(entry({ size: '1048576', sizeOperator: 's_sl', label: 'Big' }))
		);
		expect(plan.filters).toEqual([]);
		expect(plan.untranslated[0]?.reasonKey).toBe(
			'shared.gmailFilterImport.reason.unsupportedCriteria'
		);
	});

	it('separates the rules it can bring across from the ones it cannot', () => {
		const plan = parseGmailFiltersXml(
			feed(
				entry({ from: 'a@b.io', label: 'Keep' }),
				entry({ from: 'c@d.io', forwardTo: 'x@y.io' }),
				entry({ subject: 'Receipt', shouldArchive: 'true' })
			)
		);
		expect(plan.filters.map((filter) => filter.name)).toEqual(['from: a@b.io', 'subject: Receipt']);
		expect(plan.untranslated).toHaveLength(1);
	});

	it('returns an empty plan for a file that is not a filter export', () => {
		expect(parseGmailFiltersXml('<html><body>nope</body></html>')).toEqual({
			filters: [],
			untranslated: [],
		});
		expect(parseGmailFiltersXml('')).toEqual({ filters: [], untranslated: [] });
	});

	it('handles double-quoted attributes and self-closing variants', () => {
		const plan = parseGmailFiltersXml(
			`<feed><entry><apps:property name="from" value="a@b.io"></apps:property><apps:property name="label" value="Q" /></entry></feed>`
		);
		expect(plan.filters[0]?.actions).toEqual([{ type: 'addLabel', labelName: 'Q' }]);
	});
});
