/**
 * The renderer's text/plain extraction runs through the shared
 * `htmlToPlainText`, so a block's text part gets the same words every other
 * reader of the message gets, plus the two plain-text mail conventions the
 * renderer adds on top (list bullets, no trailing blanks).
 */
import { describe, it, expect } from 'vitest';
import type { EditorBlock, ListBlockContent } from '@owlat/shared';
import { extractLinks, longWordStyles, stripHtml } from '../../helpers/text';
import { diffEmails } from '../../diff';
import { renderPlainText } from '../../plaintext';

describe('stripHtml (renderer text part)', () => {
	it('drops script and style content instead of leaking it into the text part', () => {
		expect(stripHtml('<style>p{color:red}</style><p>Hi</p><script>track()</script>')).toBe('Hi');
	});

	it('decodes an escaped entity once', () => {
		expect(stripHtml('<p>Write &amp;lt;b&amp;gt; for bold</p>')).toBe('Write &lt;b&gt; for bold');
	});

	it('decodes &apos; and numeric references', () => {
		expect(stripHtml('It&apos;s &#8220;done&#x201D;')).toBe("It's “done”");
	});

	it('keeps a bare < that opens no tag', () => {
		expect(stripHtml('<p>a < b and 3 <4</p>')).toBe('a < b and 3 <4');
	});

	it('keeps the block layout: paragraphs, headings, breaks and list bullets', () => {
		expect(stripHtml('<h1>Title</h1><p>One<br>Two</p><ul><li>First</li><li>Second</li></ul>')).toBe(
			'Title\n\nOne\nTwo\n\n  - First\n  - Second'
		);
	});

	it('numbers the items of a numbered list, from its start and apart from a list inside it', () => {
		expect(
			stripHtml(
				'<p>Steps</p><ol><li style="color:#111">One</li><li>Two<ul><li>Dot</li></ul></li><li>Three</li></ol>'
			)
		).toBe('Steps\n\n  1. One\n  2. Two\n  - Dot\n  3. Three');
		expect(
			stripHtml('Then<br><ol start="3"><li>Third</li></ol><ul><li class="a">Dot</li></ul>')
		).toBe('Then\n  3. Third\n  - Dot');
	});

	it.each([
		['<ol data-start="5"><li>One</li><li>Two</li></ol>'],
		['<ol><li>One<li-icon></li-icon></li><li>Two</li></ol>'],
		['<ol><li>One</li><!-- </ol><ul> --><li>Two</li></ol>'],
		['<ol><li>One</li><style></ol></style><li>Two</li></ol>'],
	])('counts only the list tags a reader sees in %s', (html) => {
		expect(stripHtml(`Steps<br>${html}`)).toBe('Steps\n  1. One\n  2. Two');
	});

	it('leaves no trailing blanks and no run of blank lines', () => {
		expect(stripHtml('<p>One &nbsp;</p>\n\n<p>Two \t</p>')).toBe('One\n\nTwo');
	});
});

describe('extractLinks', () => {
	it('writes each link as its text and address, once when they are the same', () => {
		expect(
			extractLinks(
				'<p>See <a href="https://a.example/"><b>our site</b></a>, <a href=/c>/c</a>, ' +
					'<a href="mailto:hi@example.com">hi@example.com</a>, <a href="">none</a>, ' +
					'<a href=\'https://b.example/\'><img src="x"></a>.</p>'
			)
		).toBe(
			'<p>See our site (https://a.example/), /c, hi@example.com, none, https://b.example/.</p>'
		);
	});

	it('takes time in proportion to the text, like the pass that follows it', () => {
		const open = '<a href=x '.repeat(40_000);
		expect(extractLinks(open)).toBe(open);
		expect(stripHtml(`a${' '.repeat(400_000)}b`)).toHaveLength(400_002);
	});
});

describe('longWordStyles', () => {
	const breaks = (text: string, fontSize = 16, width = 552) =>
		longWordStyles(text, fontSize, width).length > 0;

	it('lets a long address or token break', () => {
		expect(longWordStyles('Open https://example.com/reset now', 16, 552)).toEqual([
			'word-break:break-word',
			'word-wrap:anywhere',
		]);
		expect(breaks('firstname.lastname@example.com')).toBe(true);
		expect(breaks('a1b2c3d4e5f6a1b2c3d4e5f6')).toBe(true);
		expect(breaks('order-20261226-123456789012')).toBe(true);
	});

	it('lets a word break only when it is too wide for its column or most of a phone', () => {
		expect(breaks('„Datenschutzbestimmungen“, bitte.')).toBe(false);
		expect(breaks('Datenschutzbestimmungen', 16, 138)).toBe(true);
		expect(breaks('Registrieren', 16, 90)).toBe(false);
		expect(breaks('kontakt@example.com')).toBe(false);
		expect(breaks('kontakt@example.com', 32)).toBe(true);
		expect(breaks('Donaudampfschifffahrtsgesellschaft')).toBe(true);
	});

	it('leaves text alone that has places to break', () => {
		expect(breaks('')).toBe(false);
		expect(breaks('a short text of many words that is long in total')).toBe(false);
		expect(breaks('Rindfleischetikettierungs-Überwachungsaufgaben')).toBe(false);
		expect(breaks('needs consideration—understanding, consideration–understanding')).toBe(false);
		expect(breaks('consideration…understanding')).toBe(false);
		expect(breaks('私達は毎日新しいメールを送信して顧客に最新情報を届けています。')).toBe(false);
	});

	it('does not count a placeholder, whose value may be short', () => {
		expect(breaks('Hi {{contact.properties.firstName}},')).toBe(false);
		expect(breaks('https://example.com/reset/{{token}}')).toBe(true);
	});

	it('takes time in proportion to the text', () => {
		expect(breaks('{{'.repeat(100_000))).toBe(true);
		expect(breaks(`a${'.'.repeat(200_000)}`)).toBe(true);
	});
});

describe('list block text part', () => {
	it('shows an item as written, the way the html part (which escapes it) does', () => {
		const blocks: EditorBlock[] = [
			{
				id: 'l1',
				type: 'list',
				content: {
					items: ['Press <Enter> to send', 'Tom &amp; Jerry'],
					listType: 'bullet',
				} as ListBlockContent,
			},
		];
		const text = renderPlainText(blocks);
		expect(text).toContain('- Press <Enter> to send');
		expect(text).toContain('- Tom &amp; Jerry');
	});
});

describe('diffEmails text changes', () => {
	it('quotes a changed text block as words, not as entities or script', () => {
		const diff = diffEmails('<p>Tom</p>', '<p>Tom &amp; Jerry<script>x()</script></p>');
		expect(diff.changes.map((change) => change.description)).toContain('Added text: "Tom & Jerry"');
	});
});
