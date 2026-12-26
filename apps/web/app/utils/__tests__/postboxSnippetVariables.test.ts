import { describe, it, expect } from 'vitest';
import {
	SNIPPET_VARIABLE_SOURCES,
	documentedVariable,
	promptedSnippetVariables,
	resolveSnippetBody,
	snippetTokens,
	snippetVariableSourceKey,
	type SnippetVariable,
} from '../postboxSnippetVariables';
import { createTestI18n } from '~/__tests__/i18n';

const { t } = createTestI18n().global;

const context = {
	recipientFirstName: 'Ines',
	recipientFullName: 'Ines Weber',
	recipientCompany: 'Northwind Studio',
	senderName: 'Ada Lovelace',
	senderEmail: 'ada@owlat.test',
	date: '27.08.2026',
};

describe('snippetVariableSourceKey', () => {
	it('has a translation for every source', () => {
		for (const source of SNIPPET_VARIABLE_SOURCES) {
			const key = snippetVariableSourceKey(source);
			expect(t(key)).not.toBe(key);
		}
	});
});

describe('snippetTokens', () => {
	it('lists each distinct token once, in reading order', () => {
		expect(snippetTokens('<p>Hi {{firstName}}, from {{senderName}} — {{firstName}}</p>')).toEqual([
			'firstName',
			'senderName',
		]);
	});

	it('reads the spaced spelling people hand-type into the editor', () => {
		expect(snippetTokens('{{ firstName }}')).toEqual(['firstName']);
	});

	it('is empty for a body with no tokens', () => {
		expect(snippetTokens('<p>Nothing to fill in.</p>')).toEqual([]);
	});
});

describe('resolveSnippetBody', () => {
	it('resolves an undeclared {{firstName}} exactly as it always did', () => {
		const { html, unresolved } = resolveSnippetBody('<p>Hi {{firstName}},</p>', { context });
		expect(html).toBe('<p>Hi Ines,</p>');
		expect(unresolved).toEqual([]);
	});

	it('resolves every declared source from the composer context', () => {
		const declared: SnippetVariable[] = [
			{ token: 'who', source: 'recipientFullName' },
			{ token: 'where', source: 'recipientCompany' },
			{ token: 'me', source: 'senderName' },
			{ token: 'reply', source: 'senderEmail' },
			{ token: 'when', source: 'date' },
		];
		const { html } = resolveSnippetBody('{{who}}|{{where}}|{{me}}|{{reply}}|{{when}}', {
			declared,
			context,
		});
		expect(html).toBe('Ines Weber|Northwind Studio|Ada Lovelace|ada@owlat.test|27.08.2026');
	});

	it('percent-encodes a value inside a link, and only there', () => {
		const { html } = resolveSnippetBody(
			'<p>{{who}}: <a href="https://example.com/?c={{who}}&amp;ref={{ticket}}">open</a> or <a href="{{link}}">this</a></p>',
			{
				declared: [
					{ token: 'who', source: 'recipientCompany' },
					{ token: 'link', source: 'prompt' },
				],
				context: { recipientCompany: 'A & B' },
				answers: { link: 'https://example.com/a?b=1&c=2' },
			}
		);
		expect(html).toBe(
			'<p>A &amp; B: <a href="https://example.com/?c=A%20%26%20B&amp;ref=[[ticket]]">open</a> or <a href="https://example.com/a?b=1&amp;c=2">this</a></p>'
		);
	});

	it('takes a prompt answer over anything the context could offer', () => {
		const declared: SnippetVariable[] = [{ token: 'ticket', source: 'prompt', label: 'Ticket' }];
		const { html, unresolved } = resolveSnippetBody('<p>Ref {{ticket}}</p>', {
			declared,
			context,
			answers: { ticket: ' 4471 ' },
		});
		expect(html).toBe('<p>Ref 4471</p>');
		expect(unresolved).toEqual([]);
	});

	it('HTML-escapes resolved values (recipient data is untrusted)', () => {
		const { html } = resolveSnippetBody('{{firstName}}', {
			context: { recipientFirstName: '<img src=x onerror=alert(1)>' },
		});
		expect(html).toBe('&lt;img src=x onerror=alert(1)&gt;');
	});

	it('never resolves a prompt variable from the context', () => {
		const declared: SnippetVariable[] = [{ token: 'firstName', source: 'prompt' }];
		const { unresolved } = resolveSnippetBody('{{firstName}}', { declared, context });
		expect(unresolved).toEqual(['firstName']);
	});

	/**
	 * The load-bearing policy: a variable with no value becomes a `[[...]]` gap,
	 * the placeholder the composer highlights and holds Send for, so a missing
	 * name can never go out as a raw `{{token}}`.
	 */
	it('turns an unresolved variable into a gap', () => {
		const { html, unresolved, hasGaps } = resolveSnippetBody('<p>Hi {{firstName}},</p>', {
			context: {},
		});
		expect(html).toBe('<p>Hi [[firstName]],</p>');
		expect(unresolved).toEqual(['firstName']);
		expect(hasGaps).toBe(true);
	});

	it('names the gap after its source when the caller labels it', () => {
		const { html } = resolveSnippetBody('<p>Hi {{contact.firstName}},</p>', {
			context: {},
			gapLabel: (token, source) => `${source ?? 'none'}/${token}`,
		});
		expect(html).toBe('<p>Hi [[recipientFirstName/contact.firstName]],</p>');
	});

	it('names an unanswered prompt’s gap after its question', () => {
		const declared: SnippetVariable[] = [{ token: 'ticket', source: 'prompt', label: 'Ticket' }];
		const { html } = resolveSnippetBody('Ref {{ticket}}', { declared, context });
		expect(html).toBe('Ref [[Ticket]]');
	});

	it('never makes an empty gap out of a label of only brackets', () => {
		const declared: SnippetVariable[] = [{ token: 'ticket', source: 'prompt', label: '[ ]]' }];
		const asked = resolveSnippetBody('Ref {{ticket}}', { declared, context });
		expect(asked.html).toBe('Ref [[ticket]]');
		expect(asked.hasGaps).toBe(true);
		const labelled = resolveSnippetBody('Hi {{contact.firstName}}', {
			context: {},
			gapLabel: () => '[]',
		});
		expect(labelled.html).toBe('Hi [[contact.firstName]]');
	});

	it('keeps the free gaps a reply carries, and reports them', () => {
		const { html, unresolved, hasGaps } = resolveSnippetBody(
			'<p>Hi {{firstName}}, your order [[order number]] ships today.</p>',
			{ context }
		);
		expect(html).toBe('<p>Hi Ines, your order [[order number]] ships today.</p>');
		expect(unresolved).toEqual([]);
		expect(hasGaps).toBe(true);
	});

	it('reports a gap that is only in the address of a link', () => {
		const { html, hasGaps } = resolveSnippetBody(
			'<p><a href="https://example.com/track?order={{order}}">Track it</a></p>',
			{ context }
		);
		expect(html).toContain('href="https://example.com/track?order=[[order]]"');
		expect(hasGaps).toBe(true);
	});

	it('has no gaps when everything resolves', () => {
		expect(resolveSnippetBody('<p>Hi {{firstName}}</p>', { context }).hasGaps).toBe(false);
	});

	it('reports each unresolved token once, however often it appears', () => {
		const { unresolved } = resolveSnippetBody('{{a}} {{a}} {{b}}', { context: {} });
		expect(unresolved).toEqual(['a', 'b']);
	});
});

describe('promptedSnippetVariables', () => {
	const declared: SnippetVariable[] = [
		{ token: 'ticket', source: 'prompt', label: 'Ticket number' },
		{ token: 'link', source: 'prompt' },
		{ token: 'firstName', source: 'recipientFirstName' },
	];

	it('asks only for the prompt variables the body actually uses', () => {
		const fields = promptedSnippetVariables('<p>Hi {{firstName}}, ref {{ticket}}</p>', declared);
		expect(fields.map((f) => f.token)).toEqual(['ticket']);
	});

	it('asks nothing once the tokens are edited out of the body', () => {
		expect(promptedSnippetVariables('<p>Hi there</p>', declared)).toEqual([]);
	});
});

describe('documented variables', () => {
	const full = {
		...context,
		recipientLastName: 'Weber',
		recipientEmail: 'ines@northwind.example',
		senderFirstName: 'Ada',
		threadSubject: 'Invoice 4471',
	};

	it('resolves every documented name, spaced or not', () => {
		const body =
			'{{contact.firstName}}|{{ contact.lastName }}|{{contact.email}}|{{me.firstName}}|{{me.name}}|{{thread.subject}}|{{today}}';
		expect(resolveSnippetBody(body, { context: full }).html).toBe(
			'Ines|Weber|ines@northwind.example|Ada|Ada Lovelace|Invoice 4471|27.08.2026'
		);
	});

	it('keeps an inline fallback on a dotted name', () => {
		expect(resolveSnippetBody("Hi {{contact.firstName|'there'}}", { context: {} }).html).toBe(
			'Hi there'
		);
	});

	it('reads a fallback as the HTML the reply is saved as', () => {
		const body = `<p><a href="https://example.com/?c={{co|'A &amp; B'}}">{{co|'A &amp; B'}}</a></p>`;
		expect(resolveSnippetBody(body, { context: {} }).html).toBe(
			'<p><a href="https://example.com/?c=A%20%26%20B">A &amp; B</a></p>'
		);
	});

	it('writes an unknown dotted name back as it was typed in its gap', () => {
		const { html, unresolved } = resolveSnippetBody('{{contact.shoeSize}}', { context: full });
		expect(html).toBe('[[contact.shoeSize]]');
		expect(unresolved).toEqual(['contact.shoeSize']);
	});

	it('tells the documented names apart from tokens that need declaring', () => {
		expect(documentedVariable('contact_firstName')).toBe('contact.firstName');
		expect(documentedVariable('today')).toBe('today');
		expect(documentedVariable('ticket')).toBeNull();
	});

	it('escapes a gap label like any other inserted text', () => {
		const { html } = resolveSnippetBody('{{x}}', { context: {}, gapLabel: () => '<b>' });
		expect(html).toBe('[[&lt;b&gt;]]');
	});
});
