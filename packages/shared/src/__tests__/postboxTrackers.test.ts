import { describe, it, expect } from 'vitest';
import {
	elementTrackingHints,
	isTrackingResource,
	remoteResourceHost,
	stripRemoteImages,
	type ScanWork,
} from '../postboxTrackers';
import {
	REFERENCE_FLOODS,
	SKIPPED_CONTEXT_FLOODS,
	UNTERMINATED_IMG_FLOOD,
	UNTERMINATED_QUOTE,
	type HostileShape,
} from './postboxTrackersHostileFixtures';

const PIXEL_1X1 = '<img src="https://tracker.example.com/open.gif" width="1" height="1" alt="">';
const HIDDEN_IMG = '<img src="https://tracker.example.net/o.png" style="display:none">';
const PHOTO =
	'<img src="https://cdn.example.com/photo.jpg" width="600" height="400" alt="A photo">';
const KNOWN_HOST = '<img src="https://click.list-manage.com/track/open.php?u=abc" alt="">';

/** Characters read plus steps taken by one metered strip. */
function strippingWork(html: string): number {
	const work: ScanWork = { chars: 0, steps: 0 };
	stripRemoteImages(html, work);
	return work.chars + work.steps;
}

// These bodies take two rounds, and a round reads each character a bounded
// number of times: walking, tokenizing and decoding, plus the loose readings of
// skipped text. That measured 3 to 19 reads per character. A quadratic rescan
// multiplies it by the unit count (thousands here).
const MAX_WORK_PER_CHAR = 22;
// Linear work at 4n is 4 times the work at n.
const MAX_GROWTH_AT_4N = 5;

/**
 * The guard for hostile input: count the work instead of timing it, so a
 * loaded runner cannot fail it. The work must be nonzero, bounded per input
 * character at n and 4n, grow about fourfold from n to 4n, and leave the
 * result unchanged next to an unmetered call.
 */
function expectLinearStripping(shape: HostileShape): void {
	const sizes = [shape.n, 4 * shape.n];
	const [small, large] = sizes.map((n) => {
		const html = shape.build(n);
		const work = strippingWork(html);
		expect(work, `${shape.name} at ${n}`).toBeGreaterThan(0);
		expect(work, `${shape.name} at ${n}`).toBeLessThanOrEqual(MAX_WORK_PER_CHAR * html.length);
		return work;
	}) as [number, number];
	expect(large / small, shape.name).toBeLessThan(MAX_GROWTH_AT_4N);
	const html = shape.build(shape.n);
	expect(stripRemoteImages(html, { chars: 0, steps: 0 }), shape.name).toEqual(
		stripRemoteImages(html)
	);
}

describe('isTrackingResource', () => {
	const NO_HINTS = elementTrackingHints({ width: null, height: null, style: '' });

	it('flags a 1x1 resource and names its host', () => {
		const url = 'https://tracker.example.com/open.gif';
		expect(
			isTrackingResource(url, elementTrackingHints({ width: '1', height: '1', style: '' }))
		).toBe(true);
		expect(remoteResourceHost(url)).toBe('tracker.example.com');
	});

	it('flags a zero-size element declared via inline style', () => {
		expect(
			isTrackingResource(
				'https://t.example.org/p.gif',
				elementTrackingHints({ width: null, height: null, style: 'width:0;height:0' })
			)
		).toBe(true);
	});

	it('flags a display:none element', () => {
		expect(
			isTrackingResource(
				'https://tracker.example.net/o.png',
				elementTrackingHints({ width: null, height: null, style: 'display:none' })
			)
		).toBe(true);
	});

	it('does not flag a regular photo', () => {
		expect(
			isTrackingResource(
				'https://cdn.example.com/photo.jpg',
				elementTrackingHints({ width: '600', height: '400', style: '' })
			)
		).toBe(false);
	});

	it('flags a known tracker host even at full size', () => {
		expect(isTrackingResource('https://click.list-manage.com/track/open.php?u=abc', NO_HINTS)).toBe(
			true
		);
	});

	it('does not flag an unrelated host that merely contains a pattern substring', () => {
		// evil-list-manage.com is NOT a subdomain of list-manage.com
		expect(
			isTrackingResource(
				'https://evil-list-manage.com/logo.png',
				elementTrackingHints({ width: '200', height: '80', style: '' })
			)
		).toBe(false);
	});

	it('never flags data:/cid: resources (no network fetch, cannot track)', () => {
		const pixel = elementTrackingHints({ width: '1', height: '1', style: '' });
		expect(isTrackingResource('data:image/gif;base64,R0lGOD', pixel)).toBe(false);
		expect(isTrackingResource('cid:inline-part', pixel)).toBe(false);
	});

	it('reads a URL the way the browser parser does (tabs, newlines, controls)', () => {
		const tracker = 'click.list-manage.com';
		for (const url of [
			`https:\t//${tracker}/open.gif`,
			`https:/\n/${tracker}/open.gif`,
			`\u0001\u001f https://${tracker}/open.gif\r\n`,
			`https://click.list-\tmanage.com/open.gif`,
		]) {
			expect(remoteResourceHost(url)).toBe(tracker);
			expect(isTrackingResource(url, NO_HINTS)).toBe(true);
		}
	});

	it('matches a tracker host written with a trailing root dot', () => {
		const url = 'https://click.list-manage.com./open.gif';
		expect(remoteResourceHost(url)).toBe('click.list-manage.com');
		expect(
			isTrackingResource(url, elementTrackingHints({ width: '600', height: '200', style: '' }))
		).toBe(true);
		expect(remoteResourceHost('https://CDN.Example.COM./a.png')).toBe('cdn.example.com');
	});

	it('treats a remote reference it cannot read as a tracker', () => {
		expect(isTrackingResource('open.gif', NO_HINTS)).toBe(true);
		expect(isTrackingResource('ftp://files.example/a.gif', NO_HINTS)).toBe(true);
		expect(remoteResourceHost('open.gif')).toBeNull();
	});

	it('classifies a CSS background by the element it sits on', () => {
		const url = 'https://t.example.org/bg.gif';
		expect(
			isTrackingResource(url, elementTrackingHints({ width: '1', height: '1', style: '' }))
		).toBe(true);
		expect(
			isTrackingResource(url, elementTrackingHints({ width: '600', height: null, style: '' }))
		).toBe(false);
		expect(isTrackingResource(url, NO_HINTS)).toBe(false);
	});
});

describe('elementTrackingHints', () => {
	it('requires both declared dimensions to be pixel-sized when one is large', () => {
		// A 1px-wide by 400px-tall spacer/border image is not a tracking pixel.
		expect(elementTrackingHints({ width: '1', height: '400', style: '' }).looksLikePixel).toBe(
			false
		);
	});

	it('flags a bare 1px width with no other dimension', () => {
		expect(elementTrackingHints({ width: '1', height: null, style: '' }).looksLikePixel).toBe(true);
	});
});

describe('stripRemoteImages', () => {
	const INLINE_DATA = '<img src="data:image/png;base64,iVBOR" alt="inline">';
	const INLINE_CID = '<img src="cid:logo@corp" alt="logo">';

	it('strips a 1x1 remote tracking pixel', () => {
		const out = stripRemoteImages(`<p>Hi</p>${PIXEL_1X1}`);
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).not.toContain('<img');
		expect(out.html).toContain('<p>Hi</p>');
	});

	it('strips a display:none hidden remote pixel', () => {
		const out = stripRemoteImages(`<div>Body${HIDDEN_IMG}</div>`);
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).not.toContain('tracker.example.net');
	});

	it('strips a known-tracker-host image', () => {
		const out = stripRemoteImages(KNOWN_HOST);
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).toBe('');
	});

	it('strips a full-size remote photo (all remote images, not only pixels)', () => {
		const out = stripRemoteImages(PHOTO);
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).toBe('');
	});

	it('strips a remote image whose src hides its scheme behind a tab', () => {
		const out = stripRemoteImages('<img src="https:&#9;//evil.example/beacon.gif"><p>x</p>');
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).toBe('<p>x</p>');
	});

	it('decodes character references in src before telling inline from remote', () => {
		const inline = [
			'<img src="data&colon;image/gif;base64,R0lGOD">',
			'<img src="cid&#58;logo@corp">',
			'<img src="&#x63;id:logo@corp">',
		].join('');
		expect(stripRemoteImages(inline)).toEqual({ html: inline, strippedRemoteImages: 0 });
		const out = stripRemoteImages('<img src="https&colon;&Tab;//click.list-manage.com/o"><p>x</p>');
		expect(out).toEqual({ html: '<p>x</p>', strippedRemoteImages: 1 });
	});

	it('strips a protocol-relative remote image', () => {
		const out = stripRemoteImages('<img src="//evil.example/beacon.gif">');
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).toBe('');
	});

	it('leaves inline data:/cid: images and text content untouched', () => {
		const html = `<p>Hello there</p>${INLINE_DATA}${INLINE_CID}`;
		const out = stripRemoteImages(html);
		expect(out.strippedRemoteImages).toBe(0);
		expect(out.html).toBe(html);
	});

	it('strips remote images but keeps inline ones in a mixed body', () => {
		const out = stripRemoteImages(`${INLINE_CID}${PIXEL_1X1}<p>x</p>`);
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).toContain('cid:logo@corp');
		expect(out.html).not.toContain('tracker.example.com');
	});

	it('stays linear on a flood of unterminated <img tags', () => {
		expectLinearStripping(UNTERMINATED_IMG_FLOOD);

		const out = stripRemoteImages(UNTERMINATED_IMG_FLOOD.build(50_000));
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).toBe('<img src=x '.repeat(50_000));
	});

	it('strips a remote image with `>` inside a quoted attribute value', () => {
		for (const tag of [
			'<img alt=">" src="https://cdn.example/a">',
			"<img alt='>' src='https://cdn.example/a'>",
			'<img src="https://cdn.example/a" alt="a > b">',
			"<img src='https://cdn.example/a' alt='a > b'>",
		]) {
			const out = stripRemoteImages(`<p>before</p>${tag}<p>after</p>${INLINE_CID}`);
			expect(out.strippedRemoteImages, tag).toBe(1);
			expect(out.html, tag).toBe(`<p>before</p><p>after</p>${INLINE_CID}`);
		}
	});

	it('keeps an inline image whose quoted attribute holds a `>`', () => {
		const html = '<img alt="1 > 0" src="cid:chart@corp"><p>x</p>';
		const out = stripRemoteImages(html);
		expect(out.strippedRemoteImages).toBe(0);
		expect(out.html).toBe(html);
	});

	it('does not treat an apostrophe inside an unquoted value or a name as a quote', () => {
		const out = stripRemoteImages(
			"<img alt=it's src=https://cdn.example/a><p>x</p><img data-o'k src=//cdn.example/b><p>y</p>"
		);
		expect(out.strippedRemoteImages).toBe(2);
		expect(out.html).toBe('<p>x</p><p>y</p>');
	});

	it('reads src as the browser does, not from inside another attribute', () => {
		for (const tag of [
			'<img alt=\'>src="cid:logo@corp"\' src="https://cdn.example/a">',
			'<img data-src="cid:logo@corp" src="https://cdn.example/a">',
			'<img src = "https://cdn.example/a" src="cid:logo@corp">',
		]) {
			const out = stripRemoteImages(`${tag}<p>x</p>`);
			expect(out.strippedRemoteImages, tag).toBe(1);
			expect(out.html, tag).toBe('<p>x</p>');
		}
		const inline = '<img alt="src=https://cdn.example/a" src="cid:logo@corp">';
		expect(stripRemoteImages(inline)).toEqual({ html: inline, strippedRemoteImages: 0 });
	});

	it('reads an unterminated quote to the end once and stays linear over it', () => {
		expectLinearStripping(UNTERMINATED_QUOTE);

		// The first-`>` floor still drops what it reads as a remote image, the
		// truncated tag that opens the quote included.
		const out = stripRemoteImages(UNTERMINATED_QUOTE.build(50_000));
		expect(out.strippedRemoteImages).toBe(50_001);
		expect(out.html).toBe('<p>x</p>');
	});

	it('re-reads its output when a removal joins the text around it into a tag', () => {
		const joined = '<<img src="https://cdn.example/a">img src="https://cdn.example/b"><p>x</p>';
		expect(stripRemoteImages(joined)).toEqual({ html: '<p>x</p>', strippedRemoteImages: 2 });

		// Nesting deeper than the rounds go: the last pass blanks the URL and
		// removes no tag, so what follows stays text.
		const deep = `${'<'.repeat(12)}${'img src=https://cdn.example/a>'.repeat(13)}`;
		const out = stripRemoteImages(deep);
		expect(out.strippedRemoteImages).toBeGreaterThan(0);
		expect(out.html).toContain('<img src=data:,>img src=https://cdn.example/a>');
		expect(out.html).not.toMatch(/<img[^>]*cdn\.example/i);
	});

	it('does not read an `<img` inside a comment or another tag as a tag', () => {
		const real = '<img alt=">" src="https://cdn.example/a">';
		for (const before of [
			'<!-- <img alt=" -->',
			'<!-- <img alt=" --!>',
			'<!-->',
			'<!--->',
			'<a title="<img alt=\'">',
			"<p data-x='<img alt=\"' >",
			'</p title="<img alt=\'">',
			'<!DOCTYPE x "<img alt=\'">',
			'<?php <img alt=" ?>',
			'</ <img alt=" >',
		]) {
			const out = stripRemoteImages(`${before} ${real}<p>x</p>`);
			expect(out.strippedRemoteImages, before).toBe(1);
			expect(out.html, before).toBe(`${before} <p>x</p>`);
		}
	});

	it('does not read an `<img` inside raw-text content as a tag', () => {
		const real = '<img alt=">" src="https://cdn.example/a">';
		for (const element of [
			'<style>p[title="<img alt=\'"] { color: red }</style>',
			'<STYLE>a::after { content: "<img alt=\'" }</Style >',
			'<title><img alt="</title>',
			"<textarea><img alt='</textarea>",
			'<script>var s = "<img alt=\'";</script>',
		]) {
			const out = stripRemoteImages(`${element}${real}<p>x</p>`);
			expect(out.strippedRemoteImages, element).toBe(1);
			expect(out.html, element).toBe(`${element}<p>x</p>`);
		}
	});

	it('reads a tag named after an Object.prototype member as an ordinary tag', () => {
		const img = '<img src=https://cdn.example/a>';
		expect(stripRemoteImages(`<constructor>${img}<p>x</p>`)).toEqual({
			html: '<constructor><p>x</p>',
			strippedRemoteImages: 1,
		});
		expect(stripRemoteImages(`${img}<p>x</p><Constructor>`)).toEqual({
			html: '<p>x</p><Constructor>',
			strippedRemoteImages: 1,
		});
	});

	it('still drops what the first-`>` scan sees where the tokenizer model stops', () => {
		// Outlook renders the content of a conditional comment.
		const conditional = '<!--[if mso]><img src="https://cdn.example/a"><![endif]-->';
		expect(stripRemoteImages(conditional)).toEqual({
			html: '<!--[if mso]><![endif]-->',
			strippedRemoteImages: 1,
		});
		// In SVG a CDATA section runs to `]]>`, not to its first `>`.
		const cdata =
			'<svg><![CDATA[ a > b <img alt=" ]]></svg><img src="https://cdn.example/a" alt="y"><p>x</p>';
		const out = stripRemoteImages(cdata);
		expect(out.strippedRemoteImages).toBe(1);
		expect(out.html).not.toContain('cdn.example');
	});

	it('drops raw text that hides markup when SVG or MathML is present', () => {
		// Removing the breakout `<img>` leaves the `<title>` inside MathML,
		// where it holds markup, so the `<img` in it would become a tag.
		const html =
			'<math><img src="https://cdn.example/c"><title><img alt=">" src="https://cdn.example/b">';
		expect(stripRemoteImages(html)).toEqual({
			html: '<math><title>',
			strippedRemoteImages: 2,
		});
		for (const kept of [
			`<svg viewBox="0 0 1 1"><title>Logo</title></svg>${INLINE_CID}<!-- <img alt="x"> -->`,
			`<title><b></title>${INLINE_CID}<!-- <img alt="x"> -->`,
		]) {
			expect(stripRemoteImages(kept).html).toBe(kept);
		}
	});

	it('stays linear over floods of comments and raw-text elements', () => {
		for (const shape of SKIPPED_CONTEXT_FLOODS) expectLinearStripping(shape);
	});

	it('stays linear over floods of references outside src', () => {
		for (const shape of REFERENCE_FLOODS) expectLinearStripping(shape);
	});

	it('meters every round', () => {
		// Two rounds; the second finds nothing left. Each reads the text for the
		// SVG and noscript checks, for the next `<` and for the tag it starts.
		const html = '<svg></svg><img src="https://cdn.example/a"><p>x</p>';
		const work: ScanWork = { chars: 0, steps: 0 };
		expect(stripRemoteImages(html, work).strippedRemoteImages).toBe(1);
		// Two rounds, three start tags in the first and two in the second.
		expect(work.steps).toBe(7);
		expect(work.chars).toBeGreaterThanOrEqual(5 * '<svg></svg><p>x</p>'.length);
	});

	it('takes the remote reference out of any attribute that loads one', () => {
		for (const [html, expected] of [
			// An <img> with nothing inline left to show goes whole.
			['<img srcset="https://cdn.example/a 1x, //cdn.example/b 2x">', ''],
			['<img src="" srcset="https://cdn.example/a">', ''],
			['<img src="cid:logo" srcset="https://cdn.example/a 2x">', '<img src="cid:logo" srcset=",">'],
			[
				'<img srcset="cid:logo 1x, https://cdn.example/a 2x, data:image/gif;base64,R0 3x">',
				'<img srcset="cid:logo 1x, ,, data:image/gif;base64,R0 3x">',
			],
			[
				'<picture><source srcset="https://cdn.example/a"><img src="cid:logo"></picture>',
				'<picture><source srcset=","><img src="cid:logo"></picture>',
			],
			['<input type=image src=https://cdn.example/a>', '<input type=image src=data:,>'],
			['<video poster="//cdn.example/a"></video>', '<video poster="data:,"></video>'],
			['<table background="https://cdn.example/a">', '<table background="data:,">'],
			[
				'<p style="color:red;background:#000 url(https://cdn.example/a) no-repeat">',
				'<p style="color:red;background:#000 none no-repeat">',
			],
			[
				'<p style=\'background:image-set("https://cdn.example/a" 1x)\'>',
				"<p style='background:none'>",
			],
			[
				'<p style=\'--a:"//cdn.example/a";background:image-set(var(--a) 1x)\'>',
				"<p style='--a:none;background:image-set(var(--a) 1x)'>",
			],
			['<style>p{background:url(https://cdn.example/a)}</style>', '<style></style>'],
			["<style>@import 'https://cdn.example/a'</style>", '<style></style>'],
			['<svg><image href="https://cdn.example/a"/></svg>', '<svg><image href="data:,"/></svg>'],
			[
				'<svg><image xlink:href="//cdn.example/a"/></svg>',
				'<svg><image xlink:href="data:,"/></svg>',
			],
			['<image src="https://cdn.example/a">', '<image src="data:,">'],
			['<iframe srcdoc="&lt;img src=//cdn.example/a>">', '<iframe srcdoc="data:,">'],
			['<object data="https://cdn.example/a">', '<object data="data:,">'],
			// Outlook renders both.
			[
				'<!--[if mso]><v:fill src="https://cdn.example/a"/><td background="//cdn.example/a"><![endif]-->',
				'<!--[if mso]><v:fill src="data:,"/><td background="data:,"><![endif]-->',
			],
			[
				'<!--[if mso]><style>p{background:url(//cdn.example/a)}</style><img alt="1 > 0" src="//cdn.example/a"><![endif]-->',
				'<!--[if mso]><style></style><![endif]-->',
			],
		] as const) {
			const out = stripRemoteImages(html);
			expect(out.html, html).toBe(expected);
			expect(out.strippedRemoteImages, html).toBe(html.startsWith('<!--') ? 2 : 1);
		}
	});

	it('finds a reference however its attribute is spelled', () => {
		for (const html of [
			'<IMG SRCSET = https://cdn.example/a>',
			'<img\nsrcset\n=\n"\t//cdn.example/a\n1x">',
			'<img/srcset=//cdn.example/a>',
			'<img srcset="cid:a&#32;1x&comma;https&colon;//cdn.example/a">',
			'<img srcset="data:a,&#x9;ht&#116;ps:\\\\cdn.example/a">',
			// A no-break space does not end a URL, and parentheses do not nest.
			'<img srcset="data:a\u00a0( , https://cdn.example/a 1x">',
			'<img srcset="cid:a ((), https://cdn.example/a 2x">',
			'<source srcset="cid:a,, , https:&Tab;//cdn.example/a">',
			'<p style="background:u&#114;l&lpar;https://cdn.example/a&rpar;">',
			// `&quott=` is text to the browser, not a quote that hides the url().
			'<p style="a:&quott=;background:url(https://cdn.example/a)">',
			'<p style="background:\\75 rl(https://cdn.example/a)">',
			'<p style=background:url(//cdn.example/a)>',
			'<p STYLE="background:URL( \'//cdn.example/a\' )">',
			'<td title=">" background="https://cdn.example/a">',
			'<svg><style>p{background:url&#40;https://cdn.example/a)}</style></svg>',
			'<svg><style/><image title=">" href="https://cdn.example/a"/></svg>',
			'<select><title></select><td title=">" background="https://cdn.example/a">',
		]) {
			const out = stripRemoteImages(`${html}<p>x</p>`);
			expect(out.html, html).not.toContain('cdn.example');
		}
	});

	it('empties a <title> the browser ignores inside a frameset', () => {
		expect(
			stripRemoteImages('<frameset><title><frame title="</title>" src="//cdn.example/a">').html
		).toBe('<frameset><title></title>" src="//cdn.example/a">');
	});

	it('empties a script the browser would end later than this tokenizer', () => {
		// With the script's text gone both see the quoted <td> as text.
		const quoted = '<b title="</script><td title=">" background=//cdn.example/a>">';
		expect(stripRemoteImages(`<script><!--<script></script>${quoted}`).html).toBe(
			`<script></script>${quoted}`
		);
	});

	it('keeps the rest of a tag it takes a reference out of', () => {
		// A tag that lost its `display:none` would show text the sender hid.
		expect(
			stripRemoteImages(
				'<p title="&nbsp;" style="a:&nbsp;url(//cdn.example/a);display:none" class=x>y</p>'
			).html
		).toBe('<p title="&nbsp;" style="a:&nbsp;none;display:none" class=x>y</p>');
		// Without its semicolon `&lpar` is text, not a `(` that would take the
		// declarations after it along.
		expect(
			stripRemoteImages('<p style="a:&lpar b;display:none;background:url(//cdn.example/a)">').html
		).toBe('<p style="a:&lpar b;display:none;background:none">');
		expect(stripRemoteImages('<td background=//cdn.example/a style=display:none>').html).toBe(
			'<td background=data:, style=display:none>'
		);
	});

	it('leaves inline, same-document and non-loading references alone', () => {
		const html = [
			'<img src="cid:a" srcset="cid:a 1x, data:image/png;base64,AA 2x">',
			'<td background="cid:a" style="background:url(cid:a);font-family:var(--f, \'Arial\')">',
			'<style>p{background:url(data:image/png;base64,AA);font:12px "Arial"}</style>',
			'<svg><rect fill="url(#g)"/><use href="#g"/><image href="data:image/png;base64,AA"/></svg>',
			'<a href="https://example.com/a" title="srcset=https://example.com/a">x</a>',
			'<p>src="https://example.com/a"</p>',
		].join('');
		expect(stripRemoteImages(html)).toEqual({ html, strippedRemoteImages: 0 });
	});

	it('fails soft on non-string input', () => {
		const out = stripRemoteImages(undefined as unknown as string);
		expect(out.strippedRemoteImages).toBe(0);
	});
});
