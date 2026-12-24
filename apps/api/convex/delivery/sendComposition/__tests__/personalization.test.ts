import { describe, it, expect } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { renderBlockFragment, renderEmailHtml } from '@owlat/email-renderer';
import { composeAutomation } from '../automation';
import { composeCampaign } from '../campaign';
import { personalize, personalizeBody } from '../personalization';
import { composeTransactional } from '../transactional';
import { htmlToPlainText } from '@owlat/mail-message/text/htmlToPlainText';
import { exampleAsPreviewText } from '@owlat/shared/dataVariableExamples';

describe('personalize — basic variable replacement', () => {
	it('replaces a single variable with its value', () => {
		expect(personalize('Hello {{firstName}}!', { firstName: 'John' }, { escape: 'plain' })).toBe(
			'Hello John!'
		);
	});

	it('replaces multiple variables', () => {
		expect(
			personalize(
				'Hello {{firstName}} {{lastName}}!',
				{ firstName: 'John', lastName: 'Doe' },
				{ escape: 'plain' }
			)
		).toBe('Hello John Doe!');
	});

	it('returns content unchanged when no variables present', () => {
		expect(personalize('Hello there!', { firstName: 'John' }, { escape: 'plain' })).toBe(
			'Hello there!'
		);
	});

	it('handles mixed existing and missing variables', () => {
		expect(
			personalize('Hello {{firstName}} {{lastName}}!', { firstName: 'John' }, { escape: 'plain' })
		).toBe('Hello John !');
	});

	it('handles adjacent variables', () => {
		expect(
			personalize(
				'{{firstName}}{{lastName}}',
				{ firstName: 'John', lastName: 'Doe' },
				{ escape: 'plain' }
			)
		).toBe('JohnDoe');
	});

	it('handles the same variable multiple times', () => {
		expect(
			personalize('Hi {{name}}, {{name}} is a great name!', { name: 'John' }, { escape: 'plain' })
		).toBe('Hi John, John is a great name!');
	});

	it('handles empty content', () => {
		expect(personalize('', { firstName: 'John' }, { escape: 'plain' })).toBe('');
	});
});

describe('personalize — missing values', () => {
	it('returns empty string for missing variable', () => {
		expect(personalize('Hello {{missing}}!', {}, { escape: 'plain' })).toBe('Hello !');
	});

	it('returns empty string for undefined value', () => {
		expect(personalize('Hello {{firstName}}!', { firstName: undefined }, { escape: 'plain' })).toBe(
			'Hello !'
		);
	});

	it('returns empty string for null value', () => {
		expect(personalize('Hello {{firstName}}!', { firstName: null }, { escape: 'plain' })).toBe(
			'Hello !'
		);
	});

	it('returns empty string for empty-string value', () => {
		expect(personalize('Hello {{firstName}}!', { firstName: '' }, { escape: 'plain' })).toBe(
			'Hello !'
		);
	});
});

describe('personalize — fallback syntax', () => {
	it('uses fallback when variable is missing', () => {
		expect(personalize("Hello {{firstName|'friend'}}!", {}, { escape: 'plain' })).toBe(
			'Hello friend!'
		);
	});

	it('does NOT use fallback when variable has a value', () => {
		expect(
			personalize("Hello {{firstName|'friend'}}!", { firstName: 'John' }, { escape: 'plain' })
		).toBe('Hello John!');
	});

	it('uses fallback when value is undefined', () => {
		expect(
			personalize("Hello {{firstName|'friend'}}!", { firstName: undefined }, { escape: 'plain' })
		).toBe('Hello friend!');
	});

	it('uses fallback when value is null', () => {
		expect(
			personalize("Hello {{firstName|'friend'}}!", { firstName: null }, { escape: 'plain' })
		).toBe('Hello friend!');
	});

	it('uses fallback when value is empty string', () => {
		expect(
			personalize("Hello {{firstName|'friend'}}!", { firstName: '' }, { escape: 'plain' })
		).toBe('Hello friend!');
	});

	it('handles empty fallback value', () => {
		expect(personalize("Hello {{firstName|''}}!", {}, { escape: 'plain' })).toBe('Hello !');
	});

	it('handles fallback with spaces', () => {
		expect(personalize("Hello {{firstName|'dear friend'}}!", {}, { escape: 'plain' })).toBe(
			'Hello dear friend!'
		);
	});

	it('handles multiple variables with different fallbacks', () => {
		expect(
			personalize("Hello {{firstName|'friend'}}, from {{company|'us'}}!", {}, { escape: 'plain' })
		).toBe('Hello friend, from us!');
	});
});

describe('personalize — non-string values', () => {
	it('stringifies number values', () => {
		expect(personalize('You have {{count}} items.', { count: 42 }, { escape: 'plain' })).toBe(
			'You have 42 items.'
		);
	});

	it('stringifies boolean values', () => {
		expect(personalize('Active: {{isActive}}', { isActive: true }, { escape: 'plain' })).toBe(
			'Active: true'
		);
	});

	it('handles zero as a valid value', () => {
		expect(personalize('Count: {{count}}', { count: 0 }, { escape: 'plain' })).toBe('Count: 0');
	});

	it('handles false as a valid value', () => {
		expect(personalize('Status: {{status}}', { status: false }, { escape: 'plain' })).toBe(
			'Status: false'
		);
	});
});

describe('personalize — escape: plain (passthrough)', () => {
	it('does not escape HTML-significant characters in values', () => {
		expect(
			personalize(
				'Hi {{firstName}}',
				{ firstName: '<script>alert(1)</script>' },
				{ escape: 'plain' }
			)
		).toBe('Hi <script>alert(1)</script>');
	});

	it('does not escape ampersand or quotes', () => {
		expect(personalize('Hi {{name}}', { name: `O'Reilly & "Co"` }, { escape: 'plain' })).toBe(
			`Hi O'Reilly & "Co"`
		);
	});

	it('does not escape fallback', () => {
		expect(personalize("Hi {{name|'<b>fallback</b>'}}", {}, { escape: 'plain' })).toBe(
			'Hi <b>fallback</b>'
		);
	});
});

describe('personalize — escape: html', () => {
	it('escapes <, >, &, ", and \' in values', () => {
		expect(
			personalize(
				'Hi {{firstName}}',
				{ firstName: `<a href="x">O'Reilly & Co</a>` },
				{ escape: 'html' }
			)
		).toBe('Hi &lt;a href=&quot;x&quot;&gt;O&#39;Reilly &amp; Co&lt;/a&gt;');
	});

	it('escapes ampersand', () => {
		expect(personalize('{{name}}', { name: 'A & B' }, { escape: 'html' })).toBe('A &amp; B');
	});

	it('escapes less-than', () => {
		expect(personalize('{{name}}', { name: 'a<b' }, { escape: 'html' })).toBe('a&lt;b');
	});

	it('escapes greater-than', () => {
		expect(personalize('{{name}}', { name: 'a>b' }, { escape: 'html' })).toBe('a&gt;b');
	});

	it('escapes double quotes', () => {
		expect(personalize('{{name}}', { name: 'a"b' }, { escape: 'html' })).toBe('a&quot;b');
	});

	it('escapes single quotes', () => {
		expect(personalize('{{name}}', { name: "a'b" }, { escape: 'html' })).toBe('a&#39;b');
	});

	it('escapes the fallback string the same way (consistency with worker)', () => {
		expect(personalize("Hi {{name|'<b>x</b>'}}", {}, { escape: 'html' })).toBe(
			'Hi &lt;b&gt;x&lt;/b&gt;'
		);
	});

	it('passes plain text unchanged when no HTML-significant characters present', () => {
		expect(personalize('Hi {{name}}', { name: 'John' }, { escape: 'html' })).toBe('Hi John');
	});
});

const HTML = { escape: 'html' } as const;

describe('personalize — tokens with a fallback inside rendered attributes', () => {
	// The renderer attribute-escapes every URL, so the quotes around a fallback
	// reach the send path as `&#39;`.
	const image = (src: string): EditorBlock => ({
		id: 'img',
		type: 'image',
		content: { src, alt: 'x', width: 50, align: 'center' },
	});
	const button = (url: string): EditorBlock => ({
		id: 'btn',
		type: 'button',
		content: {
			text: 'Open',
			url,
			backgroundColor: '#000000',
			textColor: '#ffffff',
			align: 'center',
			borderRadius: 4,
			paddingX: 16,
			paddingY: 8,
		},
	});

	it('uses the fallback for an image src without a value', () => {
		const rendered = renderBlockFragment(image("{{photo|'https://example.com/default.png'}}"));
		const out = personalize(rendered, {}, HTML);
		expect(out).toContain('src="https://example.com/default.png"');
		expect(out).not.toContain('{{');
	});

	it('uses the value for an image src when one is given', () => {
		const rendered = renderBlockFragment(image("{{photo|'https://example.com/default.png'}}"));
		const out = personalize(rendered, { photo: 'https://cdn.example.com/a.png' }, HTML);
		expect(out).toContain('src="https://cdn.example.com/a.png"');
		expect(out).not.toContain('default.png');
	});

	it('uses the fallback for a button url without a value, in both the HTML and the Outlook button', () => {
		const rendered = renderBlockFragment(button("{{url|'https://example.com'}}"));
		const out = personalize(rendered, {}, HTML);
		expect(out).toContain('href="https://example.com"');
		expect(out).not.toContain('{{');
	});

	it('uses the value for a button url when one is given', () => {
		const rendered = renderBlockFragment(button("{{url|'https://example.com'}}"));
		const out = personalize(rendered, { url: 'https://owlat.example/x' }, HTML);
		expect(out).toContain('href="https://owlat.example/x"');
		expect(out).not.toContain('{{');
	});

	it('attribute-escapes a fallback exactly once and keeps it inside the attribute', () => {
		const rendered = renderBlockFragment(
			image(`{{photo|'https://example.com/a.png?x=1&y=2" onerror="alert(1)'}}`)
		);
		const out = personalize(rendered, {}, HTML);
		expect(out).toContain(
			'src="https://example.com/a.png?x=1&amp;y=2&quot; onerror=&quot;alert(1)"'
		);
		expect(out).not.toContain('&amp;amp;');
		expect(out).not.toContain('" onerror="');
	});

	it('attribute-escapes a value exactly once', () => {
		const rendered = renderBlockFragment(button("{{url|'https://example.com'}}"));
		const out = personalize(rendered, { url: `https://example.com/?a=1&b='2'"` }, HTML);
		expect(out).toContain('href="https://example.com/?a=1&amp;b=&#39;2&#39;&quot;"');
	});

	it('decodes an entity in a fallback written in HTML text before escaping it once', () => {
		expect(personalize("<p>{{name|'Tom &amp; Jerry'}}</p>", {}, HTML)).toBe(
			'<p>Tom &amp; Jerry</p>'
		);
	});

	it('leaves a fallback holding a quote unresolved and escaped', () => {
		const rendered = renderBlockFragment(image(`{{photo|'https://example.com/it's.png'}}`));
		const out = personalize(rendered, {}, HTML);
		expect(out).toContain('src="{{photo|&#39;https://example.com/it&#39;s.png&#39;}}"');
	});

	it('leaves the escaped quote alone outside the html policy', () => {
		expect(personalize('{{name|&#39;x&#39;}}', {}, { escape: 'plain' })).toBe(
			'{{name|&#39;x&#39;}}'
		);
	});

	it('resolves the fallback in every attribute and in the preheader', () => {
		const fb = (name: string) => `{{${name}|'https://example.com/${name}?a=1&b=2'}}`;
		const rendered = renderEmailHtml(
			[
				{
					id: 'img',
					type: 'image',
					content: {
						src: fb('src'),
						darkSrc: fb('dark'),
						linkUrl: fb('link'),
						alt: 'x',
						width: 50,
						align: 'center',
					},
				},
				{ id: 'txt', type: 'text', content: { html: `<p><a href="${fb('textLink')}">a</a></p>` } },
				{
					id: 'menu',
					type: 'menu',
					content: { items: [{ label: 'Home', url: fb('menu') }], align: 'center' },
				},
				{
					id: 'social',
					type: 'social',
					content: {
						links: [{ platform: 'x', url: fb('social'), enabled: true }],
						iconStyle: 'filled',
						align: 'center',
						iconSize: 24,
						iconSpacing: 8,
						iconColor: '#000000',
					},
				},
			] as EditorBlock[],
			{ preheaderText: "Hi {{firstName|'there & you'}}" }
		);
		const out = personalize(rendered, {}, HTML);
		for (const name of ['src', 'dark', 'link', 'textLink', 'menu', 'social']) {
			expect(out).toContain(`https://example.com/${name}?a=1&amp;b=2`);
		}
		expect(out).toContain('Hi there &amp; you');
		expect(out).not.toContain('{{');
		expect(out).not.toContain('&amp;amp;');
	});

	it('resolves the fallback in every send composer', () => {
		const htmlContent = renderEmailHtml([
			image("{{photo|'https://example.com/default.png'}}"),
			button("{{url|'https://example.com'}}"),
		]);
		const template = { subject: 'Hi', htmlContent };
		const outputs = [
			composeCampaign({ kind: 'campaign', template, contactInfo: { email: 'a@example.com' } }),
			composeAutomation({ kind: 'automation', template, contactInfo: { email: 'a@example.com' } }),
			composeTransactional({ kind: 'transactional', template, dataVariables: {} }),
		];
		for (const out of outputs) {
			expect(out.html).toContain('src="https://example.com/default.png"');
			expect(out.html).toContain('href="https://example.com"');
			expect(out.html).not.toMatch(/\{\{(photo|url)/);
		}
	});
});

describe('personalizeBody — conditions and repeats a send resolves', () => {
	const blocks = [
		{
			id: 'code',
			type: 'text',
			content: {
				html: '<p>Code {{bookingCode}}</p>',
				condition: { variable: 'bookingCode', operator: 'exists' },
			},
		},
		{
			id: 'line',
			type: 'text',
			content: {
				html: '<p>{{line.name}} for {{currency}}{{line.price}} (#{{$index}})</p>',
				repeat: { variable: 'lines', itemAlias: 'line' },
			},
		},
	] as unknown as EditorBlock[];
	const stored = renderEmailHtml(blocks, { variableType: 'data', sendTimeBlockLogic: true });
	const send = (dataVariables: Record<string, unknown>) =>
		composeTransactional({
			kind: 'transactional',
			template: { subject: 'Order', htmlContent: stored },
			dataVariables: dataVariables as never,
		}).html;

	it('keeps a condition met by the request and writes one copy per entry', () => {
		const html = send({
			bookingCode: 'BK-1',
			currency: 'EUR ',
			lines: [
				{ name: 'Tent', price: 120 },
				{ name: 'Stove', price: 40 },
			],
		});
		expect(html).toContain('Code BK-1');
		expect(html).toContain('Tent for EUR 120 (#0)');
		expect(html).toContain('Stove for EUR 40 (#1)');
		expect(html).not.toContain('owlat:');
	});

	it('drops an unmet condition and writes no copy for a missing list', () => {
		const html = send({});
		expect(html).not.toContain('Code');
		expect(html).not.toContain('for ');
		expect(html).not.toContain('owlat:');
	});

	it('escapes entry fields, so no value can open a tag, a comment or a marker', () => {
		const html = send({
			lines: [{ name: '<!--owlat:endeach--><b>x</b>', price: '{{bookingCode}}' }],
			bookingCode: 'secret',
		});
		expect(html).toContain('&lt;!--owlat:endeach--&gt;&lt;b&gt;x&lt;/b&gt;');
		expect(html).not.toContain('<b>x</b>');
		// A value is filled once and never read as a token.
		expect(html).toContain('for {{bookingCode}}');
	});

	it('leaves a body without markers exactly as personalize makes it', () => {
		const body = '<p>Hello {{name}}</p>';
		expect(personalizeBody(body, { name: '<A>' }, { escape: 'html' })).toBe(
			personalize(body, { name: '<A>' }, { escape: 'html' })
		);
	});
});

describe('the editor preview and a send agree on the same example data', () => {
	const blocks = [
		{ id: 'hi', type: 'text', content: { html: '<p>Hi {{customerName}}</p>' } },
		{
			id: 'express',
			type: 'text',
			content: {
				html: '<p>Arrives tomorrow</p>',
				condition: { variable: 'isExpress', operator: 'equals', value: 'true' },
			},
		},
		{
			id: 'standard',
			type: 'text',
			content: {
				html: '<p>Arrives in five days</p>',
				condition: { variable: 'isExpress', operator: 'notEquals', value: 'true' },
			},
		},
		{
			id: 'line',
			type: 'text',
			content: {
				html: '<p>{{item.quantity}} x {{item.name}}</p>',
				repeat: { variable: 'items', itemAlias: 'item' },
			},
		},
	] as unknown as EditorBlock[];

	it.each([true, false])('with isExpress %s', (isExpress) => {
		// The examples as stored, and as a request would send the same data.
		const examples = {
			customerName: 'Alex',
			isExpress,
			items: [
				{ name: 'Notebook', quantity: 2 },
				{ name: 'Pen', quantity: 5 },
			],
		};
		// The preview renders from blocks with every value as text, then fills
		// the tokens left in the HTML.
		const previewValues = Object.fromEntries(
			Object.entries(examples).map(([name, value]) => [name, exampleAsPreviewText(value)])
		);
		const preview = personalize(
			renderEmailHtml(blocks, { variableType: 'data', variableValues: previewValues }),
			previewValues,
			{ escape: 'html' }
		);
		const sent = composeTransactional({
			kind: 'transactional',
			template: {
				subject: '',
				htmlContent: renderEmailHtml(blocks, { variableType: 'data', sendTimeBlockLogic: true }),
			},
			dataVariables: examples,
		}).html;

		const text = (html: string) => htmlToPlainText(html).replace(/\s+/g, ' ').trim();
		expect(text(preview)).toBe(text(sent));
		expect(text(sent)).toContain(isExpress ? 'Arrives tomorrow' : 'Arrives in five days');
		expect(text(sent)).toContain('2 x Notebook 5 x Pen');
	});
});

describe('personalizeBody — request data the send cannot trust', () => {
	const repeated = (html: string, extra: Record<string, unknown> = {}) =>
		renderEmailHtml(
			[
				{
					id: 'r',
					type: 'text',
					content: { html, repeat: { variable: 'items', itemAlias: 'item' }, ...extra },
				},
			] as unknown as EditorBlock[],
			{ variableType: 'data', sendTimeBlockLogic: true }
		);

	it('fills a field whose name is not a word, as the preview does', () => {
		const html = personalizeBody(
			repeated('<p>{{item.unit-price}}</p>'),
			{ items: [{ 'unit-price': '9.50' }] },
			{ escape: 'html' }
		);
		expect(html).toContain('9.50');
		expect(html).not.toContain('{{item.');
	});

	it('fills a field whose name the stored HTML holds entity-escaped', () => {
		const html = personalizeBody(
			repeated('<p>{{item.sales&tax}}</p>'),
			{ items: [{ 'sales&tax': '19%' }] },
			{ escape: 'html' }
		);
		expect(html).toContain('19%');
	});

	it('repeats nothing for a list sent as JSON text', () => {
		const html = personalizeBody(
			repeated('<p>Line {{item.name}}</p>'),
			{ items: '[{"name":{"toString":"x"}}]' },
			{ escape: 'html' }
		);
		expect(html).not.toContain('Line');
	});

	it('leaves a field the entry does not hold empty, even one Object.prototype has', () => {
		const html = personalizeBody(
			repeated('<p>[{{item.toString}}]</p>'),
			{ items: [{ name: 'a' }] },
			{ escape: 'html' }
		);
		expect(html).toContain('[]');
	});

	it('writes a list used as a plain token as its JSON instead of throwing', () => {
		const items = [{ toString: 'not a function' }];
		expect(personalize('Items: {{items}}', { items }, { escape: 'header' })).toBe(
			'Items: [{"toString":"not a function"}]'
		);
	});

	it('decides regions on the request data, not on the unsubscribe link the send adds', () => {
		const stored = renderEmailHtml(
			[
				{
					id: 'u',
					type: 'text',
					content: {
						html: '<p>Opt out: {{unsubscribe_link}}</p>',
						condition: { variable: 'unsubscribe_link', operator: 'exists' },
					},
				},
			] as unknown as EditorBlock[],
			{ variableType: 'data', sendTimeBlockLogic: true }
		);
		const html = composeTransactional({
			kind: 'transactional',
			template: { subject: 's', htmlContent: stored },
			dataVariables: {},
			unsubscribeUrl: 'https://owlat.example/u/1',
			preferenceUrl: 'https://owlat.example/p/1',
		}).html;
		expect(html).not.toContain('Opt out');
	});
});

describe('personalize — a variable inside a URL', () => {
	const values = {
		email: 'a+b@example.com',
		firstName: 'Tom & Jo #1',
		url: 'https://example.com/reset?token=a+b&next=/home#top',
		base: 'https://example.com',
	};
	const href = (url: string, variables: Record<string, unknown> = values) =>
		htmlHref(personalize(`<a href="${url}">Open</a>`, variables, HTML));
	const htmlHref = (html: string) =>
		/href="([^"]*)"/.exec(html)![1]!.replaceAll('&amp;', '&').replaceAll('&#39;', "'");

	it('arrives whole in every query value', () => {
		const target = new URL(href('https://example.com/?u={{email}}&amp;n={{firstName}}&amp;z=1'));
		expect([...target.searchParams]).toEqual([
			['u', 'a+b@example.com'],
			['n', 'Tom & Jo #1'],
			['z', '1'],
		]);
		expect(target.hash).toBe('');
	});

	it.each([
		['a path segment', 'https://example.com/u/{{v}}/x', 'Tom? #1', '/u/Tom%3F%20%231/x'],
		['a path of several segments', 'https://example.com/{{v}}', 'shoes/red', '/shoes/red'],
		['a fragment', 'https://example.com/#/u/{{v}}', 'a/b c', '#/u/a%2Fb%20c'],
		[
			'a value holding a URL',
			'https://example.com/?next={{v}}',
			'https://a.example/?x=%20',
			'next=https%3A%2F%2Fa.example%2F%3Fx%3D%2520',
		],
		['a mailto address', 'mailto:{{v}}', 'a+b@example.com', 'mailto:a+b@example.com'],
		['a mailto subject', 'mailto:a@example.com?subject={{v}}', 'Q & A', '?subject=Q%20%26%20A'],
		['a phone number', 'tel:{{v}}', '+49 30 123', 'tel:+49%2030%20123'],
	])('is encoded for %s', (_place, url, v, expected) => {
		expect(href(url, { v })).toMatch(new RegExp(`${escapeForRegExp(expected)}$`));
	});

	it.each([
		['the whole URL', '{{url}}', values.url],
		[
			'the scheme and host',
			'{{base}}/a?n={{firstName}}',
			'https://example.com/a?n=Tom%20%26%20Jo%20%231',
		],
		['the host', 'https://{{host}}/a', 'https://shop.example:8080/a'],
		['the rest of a URL after its host', '{{base}}{{path}}', 'https://example.com/reset?token=1'],
		['a prepared query string', 'https://example.com/?{{query}}', 'https://example.com/?a=1&b=2'],
	])('stays as it is when it is %s', (_place, url, expected) => {
		const variables = {
			...values,
			host: 'shop.example:8080',
			path: '/reset?token=1',
			query: 'a=1&b=2',
		};
		expect(href(url, variables)).toBe(expected);
	});

	it('encodes what follows a variable by where that variable ended', () => {
		expect(href('{{url}}{{firstName}}')).toBe(`${values.url}Tom%20%26%20Jo%20%231`);
	});

	it('keeps a value or fallback that is already encoded', () => {
		expect(href('https://example.com/?n={{v}}', { v: 'Tom%20%26%20Jo' })).toMatch(
			/n=Tom%20%26%20Jo$/
		);
		expect(href('https://example.com/{{v}}', { v: 'a%20b/c' })).toMatch(/\/a%20b\/c$/);
		expect(href('https://example.com/?n={{v|&#39;my%20friend&#39;}}', {})).toMatch(
			/n=my%20friend$/
		);
		// A raw percent sign is not an escape.
		expect(href('https://example.com/?n={{v}}', { v: '50% off' })).toMatch(/n=50%25%20off$/);
	});

	it('encodes a fallback for its place', () => {
		expect(href('https://example.com/?n={{v|&#39;you &amp; me&#39;}}', {})).toMatch(
			/n=you%20%26%20me$/
		);
	});

	it('cannot leave the attribute or throw on a broken character', () => {
		const html = personalize(
			'<a href="https://example.com/?n={{v}}">x</a>',
			{ v: `"><b>'\ud800` },
			HTML
		);
		expect(html).toBe('<a href="https://example.com/?n=%22%3E%3Cb%3E%27%EF%BF%BD">x</a>');
	});

	it('leaves text and other attributes alone', () => {
		expect(
			personalize(
				'<p title="?n={{firstName}}">href="https://example.com/?n={{firstName}}"</p>',
				values,
				HTML
			)
		).toBe('<p title="?n=Tom &amp; Jo #1">href="https://example.com/?n=Tom &amp; Jo #1"</p>');
	});

	it('covers the rendered link, button, image and Outlook markup', () => {
		const url = (name: string) => `https://example.com/${name}?a=1&n={{firstName}}`;
		const rendered = renderEmailHtml([
			{ id: 't', type: 'text', content: { html: `<p><a href="${url('text')}">a</a></p>` } },
			{
				id: 'b',
				type: 'button',
				content: {
					text: 'Open',
					url: url('button'),
					buttonWidth: '200px',
					backgroundColor: '#000000',
					textColor: '#ffffff',
					align: 'center',
					borderRadius: 8,
					paddingX: 16,
					paddingY: 8,
				},
			},
			{
				id: 'i',
				type: 'image',
				content: { src: url('src'), linkUrl: url('image'), alt: 'x', width: 50, align: 'center' },
			},
			{
				id: 'v',
				type: 'video',
				content: { videoUrl: url('video'), thumbnailUrl: url('thumb'), alt: 'x', width: 100 },
			},
		] as unknown as EditorBlock[]);
		expect(rendered).toMatch(/<v:roundrect[^>]* href="[^"]*button\?/);
		const out = personalize(rendered, values, HTML);
		for (const name of ['text', 'button', 'src', 'image', 'video', 'thumb']) {
			const targets = [...out.matchAll(new RegExp(`/${name}\\?a=1&amp;n=([^"]*)`, 'g'))];
			expect(targets.length, name).toBeGreaterThan(0);
			for (const [, value] of targets) expect(value, name).toMatch(/^Tom%20%26%20Jo%20%231/);
		}
	});

	it('encodes the fields of a repeated entry next to other variables', () => {
		const html = personalizeBody(
			renderEmailHtml(
				[
					{
						id: 'r',
						type: 'text',
						content: {
							html: '<p><a href="https://example.com/{{item.id}}?n={{firstName}}&i={{item.name}}&x={{$index}}">a</a></p>',
							repeat: { variable: 'items', itemAlias: 'item' },
						},
					},
				] as unknown as EditorBlock[],
				{ variableType: 'data', sendTimeBlockLogic: true }
			),
			{ firstName: 'A&B', items: [{ id: 'a b', name: 'C#D' }] },
			HTML
		);
		expect(htmlHref(html)).toBe('https://example.com/a%20b?n=A%26B&i=C%23D&x=0');
	});

	it('encodes URLs in the text part, and only those', () => {
		const text = (content: string) => personalize(content, values, { escape: 'plain' });
		expect(
			text('Hi {{firstName}}, open (https://example.com/?n={{firstName}}) {{firstName}}')
		).toBe('Hi Tom & Jo #1, open (https://example.com/?n=Tom%20%26%20Jo%20%231) Tom & Jo #1');
		expect(text('Open ({{base}}/a?n={{firstName}})')).toBe(
			'Open (https://example.com/a?n=Tom%20%26%20Jo%20%231)'
		);
		expect(text('Open ({{url}})')).toBe(`Open (${values.url})`);
		expect(text('A/{{firstName}}')).toBe('A/Tom & Jo #1');
		// A label can end in a scheme's name.
		expect(text('Hotel:{{firstName}} Tel:{{firstName}}')).toBe('Hotel:Tom & Jo #1 Tel:Tom & Jo #1');
		expect(text('Call (tel:{{firstName}})')).toBe('Call (tel:Tom%20&%20Jo%20%231)');
	});

	it('leaves the subject alone', () => {
		expect(personalize('https://example.com/?n={{firstName}}', values, { escape: 'header' })).toBe(
			'https://example.com/?n=Tom & Jo #1'
		);
	});

	it('keeps the unsubscribe link an automation step defers to the worker', () => {
		const step = composeAutomation({
			kind: 'automation',
			template: {
				subject: 's',
				htmlContent:
					'<a href="{{unsubscribe_link}}&amp;n={{firstName}}">a</a><a href="https://example.com/?u={{unsubscribe_link}}">b</a>',
			},
			contactInfo: { email: 'a@example.com', firstName: 'A&B' },
		}).html;
		const sent = composeTransactional({
			kind: 'transactional',
			template: { subject: 's', htmlContent: step },
			unsubscribeUrl: 'https://owlat.example/unsubscribe?token=1',
			preferenceUrl: 'https://owlat.example/p',
		}).html;
		expect(sent).toBe(
			'<a href="https://owlat.example/unsubscribe?token=1&amp;n=A%26B">a</a>' +
				'<a href="https://example.com/?u=https%3A%2F%2Fowlat.example%2Funsubscribe%3Ftoken%3D1">b</a>'
		);
	});
});

const escapeForRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
