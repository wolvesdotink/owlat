import { describe, it, expect, vi } from 'vitest';
import {
	renderDraftBodies as renderBodies,
	type DraftBodySource,
	type RenderDraftBodiesOptions,
} from '../draftBodies';
import { preheaderTextHtml } from '../preheader';

const renderDraftBodies = (
	draft: DraftBodySource,
	options: Partial<RenderDraftBodiesOptions> = {}
) =>
	renderBodies(draft, { assetBaseUrl: 'https://mail.example.com', isLightOnly: false, ...options });

/**
 * The shared derivation behind BOTH the outbound dispatch action and the
 * composer's "Preview as sent" (plan idea 14). The point of these tests is that
 * the plain-text alternative the sender is shown is the one that ships — so
 * they assert on `text` at least as hard as on `html`.
 */
describe('renderDraftBodies', () => {
	const simpleDraft = {
		composerMode: 'simple',
		bodyHtml: '<p>Hi Ines,</p><p>The invoice is attached.</p>',
		subject: 'Invoice 4471',
	};

	it('wraps simple-mode HTML into a full document and derives its plain text', () => {
		const bodies = renderDraftBodies(simpleDraft);
		expect(bodies.html).toContain('The invoice is attached.');
		expect(bodies.html.toLowerCase()).toContain('<html');
		expect(bodies.text).toContain('Hi Ines,');
		expect(bodies.text).toContain('The invoice is attached.');
		// Plain text is plain: no tags survive into the text/plain alternative.
		expect(bodies.text).not.toMatch(/<[a-z]/i);
	});

	it('honours an author-written text/plain override', () => {
		const bodies = renderDraftBodies({ ...simpleDraft, bodyText: 'See the attached invoice.' });
		expect(bodies.text).toBe('See the attached invoice.');
	});

	it('keeps pasted `!important` styles in GMX and WEB.DE, which drop such declarations', () => {
		const bodyHtml = '<p style="color:#b91c1c !important">Hi</p>';
		const { html } = renderDraftBodies({ ...simpleDraft, bodyHtml });
		expect(html).toContain('<p style="color:#b91c1c;color:#b91c1c !important">Hi</p>');
	});

	it('renders the dark variant from the same source', () => {
		const light = renderDraftBodies(simpleDraft);
		const dark = renderDraftBodies(simpleDraft, { darkMode: true });
		expect(dark.html).not.toBe(light.html);
		// The text/plain alternative has no colours to invert — a dark preview
		// must not imply the recipient gets different words.
		expect(dark.text).toBe(light.text);
	});

	it('renders a block design, interactive blocks included', () => {
		const blocks = [
			{
				id: 'a',
				type: 'text',
				content: { html: '<p>Quarterly numbers</p>', blockType: 'paragraph', fontSize: 16 },
			},
			{
				id: 'b',
				type: 'accordion',
				content: { sections: [{ id: 's1', title: 'Detail', items: [] }] },
			},
		];
		const bodies = renderDraftBodies({
			composerMode: 'full',
			bodyBlocks: JSON.stringify(blocks),
			subject: 'Q3',
		});
		expect(bodies.html).toContain('Quarterly numbers');
		expect(bodies.text).toContain('Quarterly numbers');
		expect(bodies.html).toContain('Detail');
		expect(bodies.text).toContain('Detail');
	});

	it('sends a design light only when the brand kit says so, and a written mail as ever', () => {
		const design = {
			composerMode: 'full',
			bodyBlocks: JSON.stringify([
				{ id: 'b', type: 'button', content: { text: 'Open', url: 'https://example.com' } },
			]),
		};
		expect(renderDraftBodies(design).html).toContain('prefers-color-scheme');
		const light = renderDraftBodies(design, { isLightOnly: true }).html;
		expect(light).toContain('<meta name="color-scheme" content="light only">');
		expect(light).not.toContain('prefers-color-scheme');
		expect(renderDraftBodies(simpleDraft, { isLightOnly: true })).toEqual(
			renderDraftBodies(simpleDraft)
		);
	});

	it('falls back to bodyHtml and reports when the blocks will not parse', () => {
		const onBlockParseError = vi.fn();
		const bodies = renderDraftBodies(
			{ composerMode: 'full', bodyBlocks: '{not json', bodyHtml: '<p>Fallback body</p>' },
			{ onBlockParseError }
		);
		expect(onBlockParseError).toHaveBeenCalledOnce();
		expect(bodies.html).toContain('Fallback body');
		expect(bodies.text).toContain('Fallback body');
	});

	it.each([
		['null', 'null'],
		['an object', '{"blocks":[]}'],
		['a string', '"<p>Design</p>"'],
		['an entry that is not an object', '["text"]'],
		['an entry without a type', '[{"id":"a","content":{"html":"<p>Design</p>"}}]'],
		['an entry with a numeric type', '[{"id":"a","type":3,"content":{}}]'],
		['an entry without content', '[{"id":"a","type":"text"}]'],
		['an entry whose content is a list', '[{"id":"a","type":"text","content":["x"]}]'],
	])('falls back to bodyHtml and reports blocks holding %s', (_name, bodyBlocks) => {
		const onBlockParseError = vi.fn();
		const bodies = renderDraftBodies(
			{ composerMode: 'full', bodyBlocks, bodyHtml: '<p>Fallback body</p>' },
			{ onBlockParseError }
		);
		expect(onBlockParseError).toHaveBeenCalledOnce();
		expect(bodies.html).toContain('Fallback body');
		expect(bodies.text).toContain('Fallback body');
	});

	it('renders Blocks without an id and of a type no module renders', () => {
		const onBlockParseError = vi.fn();
		const bodies = renderDraftBodies(
			{
				composerMode: 'full',
				bodyBlocks: JSON.stringify([
					{ type: 'text', content: { html: '<p>Legacy without id</p>' } },
					{ id: 'p', type: 'plugin.unknown-block', content: {} },
				]),
				bodyHtml: '<p>Fallback body</p>',
			},
			{ onBlockParseError }
		);
		expect(onBlockParseError).not.toHaveBeenCalled();
		expect(bodies.html).toContain('Legacy without id');
		expect(bodies.html).not.toContain('Fallback body');
	});

	it('treats an empty designer as simple mode rather than rendering nothing', () => {
		const bodies = renderDraftBodies({
			composerMode: 'full',
			bodyBlocks: '[]',
			bodyHtml: '<p>Typed before switching modes</p>',
		});
		expect(bodies.text).toContain('Typed before switching modes');
	});

	it('survives a draft with no body at all', () => {
		const bodies = renderDraftBodies({});
		expect(typeof bodies.html).toBe('string');
		expect(typeof bodies.text).toBe('string');
	});
});

describe('renderDraftBodies as person-to-person mail', () => {
	const text = (html: string, content: object = {}) => ({
		id: 't',
		type: 'text',
		content: { html, blockType: 'paragraph', ...content },
	});
	const divider = { id: 'd', type: 'divider', content: { color: '#dddddd', thickness: 1 } };
	const design = (...blocks: object[]) => ({
		composerMode: 'full',
		bodyBlocks: JSON.stringify(blocks),
	});
	const NEWSLETTER = /<center|owlat-wrap|max-width:600px|<style|\[if mso\]/;
	const body = '<p>Hallo Ines,</p><p>passt so.</p>';

	it('sends a written mail without the newsletter layout', () => {
		const { html } = renderDraftBodies({ composerMode: 'simple', bodyHtml: body });
		expect(html).not.toMatch(NEWSLETTER);
		expect(html).not.toContain('<table');
		expect(html).toContain(`line-height:1.5">${body}</div>`);
		expect(html.length).toBeLessThan(body.length + 400);
	});

	it('sends a design made of text alone the same way, with its text settings', () => {
		const { html } = renderDraftBodies(
			design(text('Hallo', { fontSize: 20, textColor: '#aa0000' }), text('Bis bald'))
		);
		expect(html).not.toMatch(NEWSLETTER);
		expect(html).toContain('font-size:20px;color:#aa0000');
		expect(html).toContain('Bis bald');
	});

	it.each([
		['another block', [text('Hallo'), divider]],
		['text hidden on phones', [text('Hallo', { hideOnMobile: true })]],
		['text hidden on desktops', [text('Hallo', { hideOnDesktop: true })]],
		['text with a phone size', [text('Hallo', { mobileFontSize: 22 })]],
		['text with a dark background', [text('Hallo', { darkBackgroundColor: '#112233' })]],
		['text with a dark colour', [text('Hallo', { darkTextColor: '#ddeeff' })]],
	])('keeps the layout of a design with %s', (_name, blocks) => {
		const { html } = renderDraftBodies(design(...blocks));
		expect(html).toContain('owlat-wrap');
		expect(html).toContain('<style');
	});

	it('previews what every recipient sees when a mobile-only block opens a design', () => {
		const { html, text: plain } = renderDraftBodies(
			design(text('Handy', { hideOnDesktop: true }), text('Rechner', { hideOnMobile: true }))
		);
		expect(preheaderTextHtml(html)).toBe('Rechner');
		expect(plain).toBe('Rechner');
	});

	it.each([
		['simple mail', { composerMode: 'simple', bodyHtml: body }],
		['a design', design(text('Hallo'), divider)],
	])('names no language nobody chose in %s', (_name, draft) => {
		expect(renderDraftBodies(draft).html).not.toMatch(/\slang=/);
	});

	it('titles a design with its subject', () => {
		const draft = { ...design(text('Hallo'), divider), subject: 'Angebot <A & B>' };
		expect(renderDraftBodies(draft).html).toContain('<title>Angebot &lt;A &amp; B&gt;</title>');
	});

	it('lets the text decide the direction of simple mail', () => {
		const { html } = renderDraftBodies({ composerMode: 'simple', bodyHtml: '<p>שלום</p>' });
		expect(html).toContain('<body><div dir="auto"');
	});

	it('strips active markup from simple mail', () => {
		const { html } = renderDraftBodies({
			composerMode: 'simple',
			bodyHtml: '<p onclick="x()">Hi</p><script>x()</script>',
		});
		expect(html).toContain('<p>Hi</p>');
		expect(html).not.toMatch(/script|onclick/);
	});

	it('loads social icons from the web app of the instance', () => {
		const { html } = renderDraftBodies(
			design({
				id: 's',
				type: 'social',
				content: { links: [{ enabled: true, platform: 'github', url: 'https://example.com/x' }] },
			})
		);
		expect(html).toContain('src="https://mail.example.com/social-icons/badge/github.png"');
	});
});

describe('a design in a reply or a forward', () => {
	const text = (html: string) => ({ id: 't', type: 'text', content: { html } });
	const divider = { id: 'd', type: 'divider', content: { color: '#dddddd', thickness: 1 } };
	const SIGNATURE = '<br><br><div data-postbox-signature="true"><p>Ines Ortiz</p></div>';
	const QUOTE =
		'<br><br><div class="gmail_quote"><div>On Monday, Jonas wrote:</div>' +
		'<blockquote class="gmail_quote"><p>Could you send the invoice?</p></blockquote></div>';
	const WRITTEN = '<div data-postbox-design="true"><p>Here it is</p></div>';
	const design = (bodyHtml: string, ...blocks: object[]) => ({
		composerMode: 'full',
		bodyBlocks: JSON.stringify(blocks),
		bodyHtml,
	});
	const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

	it.each([
		['of text alone', [text('<p>Here it is</p>')]],
		['with a layout', [text('<p>Here it is</p>'), divider]],
	])('sends a design %s, then the signature, then the quote, once each', (_name, blocks) => {
		const { html, text: plain } = renderDraftBodies(
			design(`${WRITTEN}${SIGNATURE}${QUOTE}`, ...blocks)
		);
		for (const body of [html, plain]) {
			const order = ['Here it is', 'Ines Ortiz', 'On Monday, Jonas wrote:', 'Could you send'];
			expect(order.map((part) => count(body, part))).toEqual([1, 1, 1, 1]);
			const at = order.map((part) => body.indexOf(part));
			expect(at).toEqual([...at].sort((a, b) => a - b));
		}
		// One document, with all of it in the body.
		expect(count(html, '</body>')).toBe(1);
		expect(html.indexOf('Could you send')).toBeLessThan(html.indexOf('</body>'));
	});

	it('keeps the quoted mail light in dark mode, where its own colours stay readable', () => {
		const { html } = renderDraftBodies(design(QUOTE, text('<p>Here it is</p>'), divider), {
			darkMode: true,
		});
		const surface = html.lastIndexOf('owlat-own-bg', html.indexOf('On Monday'));
		expect(surface).toBeGreaterThan(html.indexOf('Here it is'));
	});

	it('strips active markup from the quote', () => {
		const { html } = renderDraftBodies(
			design('<div class="gmail_quote"><p onclick="x()">Hi</p><script>x()</script></div>', divider)
		);
		expect(html).toContain('<p style="margin:1em 0">Hi</p>');
		expect(html).not.toMatch(/<script|onclick/);
	});

	it('renders a design without a quote as it is', () => {
		const blocks = [text('<p>Here it is</p>'), divider];
		expect(renderDraftBodies(design(WRITTEN, ...blocks))).toEqual(
			renderDraftBodies(design('', ...blocks))
		);
	});

	it('still sends the plain text a person wrote by hand', () => {
		const { text: plain } = renderDraftBodies({
			...design(QUOTE, text('<p>Here it is</p>')),
			bodyText: 'By hand',
		});
		expect(plain).toBe('By hand');
	});
});
