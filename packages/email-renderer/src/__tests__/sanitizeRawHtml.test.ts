import { describe, it, expect } from 'vitest';
import { sanitizeForwardedHtml, sanitizePersonalHtml } from '../personalHtml';
import { sanitizeRawHtml } from '../sanitize';

/**
 * XSS corpus for the raw-HTML sanitizer.
 *
 * The previous regex implementation was vulnerable to nested-tag
 * concatenation, mutation XSS, and HTML5 parser quirks. This test ensures
 * the sanitize-html-backed implementation strips script execution paths
 * across the OWASP cheat sheet, mutation-XSS catalogue, and a handful of
 * sanitizer-bypass payloads seen in the wild.
 *
 * Convention: every assertion either checks that a dangerous substring is
 * gone, or that the explicit `alert(1)`/`onerror` execution context is gone.
 * We don't try to over-fit on exact output strings — sanitize-html may
 * remove tags or just their attributes, both are acceptable defenses.
 */

const SUSPICIOUS = [
	'<script',
	'</script',
	'<iframe',
	'<svg',
	'<object',
	'<embed',
	'<form',
	'<style',
	'<meta',
	'<link',
	'<base',
	'<applet',
	'javascript:',
	'vbscript:',
	'data:text/html',
	'onerror=',
	'onload=',
	'onclick=',
	'onfocus=',
	'onmouseover=',
];

function assertNoDanger(output: string) {
	const lower = output.toLowerCase();
	for (const needle of SUSPICIOUS) {
		expect(lower).not.toContain(needle);
	}
}

describe('sanitizeRawHtml — direct script injection', () => {
	it.each([
		'<script>alert(1)</script>',
		'<SCRIPT>alert(1)</SCRIPT>',
		'<script src="//evil.com/x.js"></script>',
		'<script\ttype="text/javascript">alert(1)</script>',
		'<script\nsrc="evil.js"></script>',
	])('strips: %s', (payload) => {
		assertNoDanger(sanitizeRawHtml(payload));
	});
});

describe('sanitizeRawHtml — nested / concatenation tricks', () => {
	// Regex-based sanitizers were vulnerable to <scr<script>ipt> because
	// stripping the inner <script> leaves <script>ipt>. sanitize-html parses
	// HTML5 properly so this should be defused.
	it.each([
		'<scr<script>ipt>alert(1)</scr</script>ipt>',
		'<<script>script>alert(1)<</script>/script>',
		'<scr<script>ipt src=x>alert(1)<<<<<script>',
		'<sCrIpT>alert(1)</ScRiPt>',
	])('defuses concatenation: %s', (payload) => {
		const out = sanitizeRawHtml(payload);
		assertNoDanger(out);
	});
});

describe('sanitizeRawHtml — event-handler attributes', () => {
	it.each([
		'<img src=x onerror="alert(1)">',
		'<img src=x onerror=alert(1)>',
		'<img src=x ONERROR="alert(1)">',
		'<div onclick="alert(1)">click</div>',
		'<body onload="alert(1)">x</body>',
		'<input onfocus="alert(1)" autofocus>',
		'<svg onload="alert(1)"></svg>',
		'<a href="x" onmouseover="alert(1)">x</a>',
		// Newlines and tabs inside the attribute name (parser oddities)
		'<img src=x on\nerror="alert(1)">',
		'<img src=x on\terror="alert(1)">',
	])('strips event handler: %s', (payload) => {
		assertNoDanger(sanitizeRawHtml(payload));
	});
});

describe('sanitizeRawHtml — dangerous URI schemes', () => {
	it.each([
		'<a href="javascript:alert(1)">x</a>',
		'<a href="JAVASCRIPT:alert(1)">x</a>',
		'<a href=" javascript:alert(1)">x</a>',
		'<a href="java\tscript:alert(1)">x</a>',
		'<a href="vbscript:msgbox(1)">x</a>',
		'<a href="data:text/html,<script>alert(1)</script>">x</a>',
		'<img src="javascript:alert(1)">',
		'<form action="javascript:alert(1)"><input></form>',
	])('strips: %s', (payload) => {
		assertNoDanger(sanitizeRawHtml(payload));
	});
});

describe('sanitizeRawHtml — embedded frame / object', () => {
	it.each([
		'<iframe src="//evil.com"></iframe>',
		'<iframe srcdoc="<script>alert(1)</script>"></iframe>',
		'<object data="evil.swf"></object>',
		'<embed src="evil.swf">',
		'<applet code="Evil.class"></applet>',
	])('strips: %s', (payload) => {
		assertNoDanger(sanitizeRawHtml(payload));
	});
});

describe('sanitizeRawHtml — form / input', () => {
	it.each([
		'<form action="//evil.com"><input name="x"></form>',
		'<input type="image" src="x" onerror="alert(1)">',
		'<button onclick="alert(1)">x</button>',
		'<textarea onfocus="alert(1)">x</textarea>',
	])('strips: %s', (payload) => {
		assertNoDanger(sanitizeRawHtml(payload));
	});
});

describe('sanitizeRawHtml — style / CSS injection', () => {
	it.each([
		'<style>body{background:url(javascript:alert(1))}</style>',
		'<div style="background-image: url(javascript:alert(1))">x</div>',
		'<div style="background:url(\'javascript:alert(1)\')">x</div>',
		'<div style="behavior: url(x.htc)">x</div>',
		'<div style="-moz-binding: url(evil.xml)">x</div>',
		'<div style="expression(alert(1))">x</div>',
		'<style>@import url(//evil.com/x.css);</style>',
	])('strips: %s', (payload) => {
		const out = sanitizeRawHtml(payload);
		assertNoDanger(out);
		expect(out.toLowerCase()).not.toContain('expression(');
		expect(out.toLowerCase()).not.toContain('-moz-binding');
		expect(out.toLowerCase()).not.toContain('behavior:');
		expect(out.toLowerCase()).not.toContain('@import');
	});
});

describe('sanitizeRawHtml — mutation XSS / parser quirks', () => {
	it.each([
		// HTML comment evasion
		'<!--<script>alert(1)//--><script>alert(1)</script>',
		// CDATA-like
		'<![CDATA[<script>alert(1)</script>]]>',
		// noscript-wrapped scripts
		'<noscript><p title="</noscript><img src=x onerror=alert(1)>">x</p></noscript>',
		// XML namespace tricks (foreign content switching)
		'<svg><script>alert(1)</script></svg>',
		'<math><mtext><script>alert(1)</script></mtext></math>',
		'<svg><animate onbegin="alert(1)"></animate></svg>',
		// Base tag hijack
		'<base href="//evil.com/">',
		// Meta refresh
		'<meta http-equiv="refresh" content="0;url=//evil.com">',
	])('defuses: %s', (payload) => {
		assertNoDanger(sanitizeRawHtml(payload));
	});
});

describe('sanitizeRawHtml — keeps safe HTML intact', () => {
	it('keeps a paragraph with safe formatting', () => {
		const html = '<p><b>Hello</b> <i>world</i>. <a href="https://example.com">Link</a></p>';
		const out = sanitizeRawHtml(html);
		expect(out).toContain('<p>');
		expect(out).toContain('<b>Hello</b>');
		expect(out).toContain('<i>world</i>');
		expect(out).toContain('href="https://example.com"');
	});

	it('keeps mailto and tel links', () => {
		const html = '<a href="mailto:a@b.com">mail</a> <a href="tel:+1234">call</a>';
		const out = sanitizeRawHtml(html);
		expect(out).toContain('mailto:a@b.com');
		expect(out).toContain('tel:+1234');
	});

	it('keeps images with cid: scheme (inline attachments)', () => {
		const html = '<img src="cid:logo123" alt="logo">';
		const out = sanitizeRawHtml(html);
		expect(out).toContain('cid:logo123');
	});

	it('returns empty string for empty / falsy input', () => {
		expect(sanitizeRawHtml('')).toBe('');
	});
});

describe('sanitizeRawHtml — email layout markup', () => {
	it.each([
		'<center>x</center>',
		'<font color="#cc0000" face="Arial, sans-serif" size="4">x</font>',
		'<s>old</s><strike>older</strike>',
		'<p align="center">x</p>',
		'<h2 align="right">x</h2>',
		'<div align="center">x</div>',
		'<hr align="center" width="80%" size="1" color="#dddddd" noshade />',
		'<img src="https://example.com/a.png" alt="" width="20" height="20" align="left" border="0" hspace="4" vspace="4" />',
		'<table role="presentation" height="80" background="https://example.com/bg.png"><tbody valign="top"><tr><td background="http://example.com/bg.png" nowrap>x</td></tr></tbody></table>',
	])('keeps: %s', (html) => {
		expect(sanitizeRawHtml(html)).toBe(html);
	});

	it.each([
		'background:#fff',
		'background:rgba(0, 0, 0, 0.5)',
		"background:#eee url('https://example.com/bg.png') no-repeat center / cover",
		'background:linear-gradient(90deg, #fff 0%, rgba(0,0,0,.2) 100%)',
		'background-image:url(https://example.com/a.png?x=1)',
		'background-image:url(https://example.com/a.png), linear-gradient(#fff, #000)',
		'background-position:50% 0',
		'background-repeat:no-repeat',
		'background-size:cover',
		'border-top:1px solid #ccc',
		'border-color:#ccc',
		'border-style:solid dashed',
		'border-width:1px 0',
		'border-collapse:collapse',
		'border-spacing:0',
		'padding-left:12px',
		'margin:0 auto',
		'margin-bottom:1.5em',
		'min-width:200px',
		'min-height:20px',
		'max-height:200px',
		'display:inline-block',
		'display:none',
		'vertical-align:middle',
		'white-space:nowrap',
		'word-break:break-word',
		'overflow-wrap:break-word',
		'word-wrap:break-word',
		'letter-spacing:-0.5px',
		'text-transform:uppercase',
		'list-style-type:square',
		'table-layout:fixed',
		'mso-line-height-rule:exactly',
		'mso-table-lspace:0pt',
		'mso-table-rspace:0pt',
		'mso-padding-alt:0 12px',
		'color:hsl(210 80% 70% / 0.9)',
		'color:#333 !important',
	])('keeps the style %s', (style) => {
		expect(sanitizeRawHtml(`<p style="${style}">x</p>`)).toBe(`<p style="${style}">x</p>`);
	});
});

describe('sanitizeRawHtml — attacks on the email layout markup', () => {
	it.each([
		'<center onclick="alert(1)">x</center>',
		'<font color="red" onmouseover="alert(1)">x</font>',
		'<font color="&quot; onload=alert(1) x=&quot;">x</font>',
		'<font face="x&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">x</font>',
		'<svg><font color="red"><script>alert(1)</script></font></svg>',
		'<math><center><style><img src=x onerror=alert(1)></style></center></math>',
		'<strike><scr<script>ipt>alert(1)</script></strike>',
		'<hr color="red" onfocus="alert(1)">',
	])('leaves no active content in: %s', (html) => {
		const out = sanitizeRawHtml(html);
		// Quotes and angle brackets inside a kept value stay escaped, so the only
		// markup left is what a parser sees outside attribute values.
		const markup = out.replace(/"[^"]*"/g, '""');
		assertNoDanger(markup);
	});

	it.each([
		'javascript:alert(1)',
		'java&#9;script:alert(1)',
		'&#106;avascript:alert(1)',
		'vbscript:x',
		'data:text/html,<script>alert(1)</script>',
		'data:image/svg+xml,<svg onload=alert(1)>',
		'//evil.example/x.png',
		'mailto:a@example.com',
		'file:///etc/passwd',
	])('drops a table or cell background of %s', (url) => {
		expect(
			sanitizeRawHtml(`<table background="${url}"><tr><td background="${url}">x</td></tr></table>`)
		).toBe('<table><tr><td>x</td></tr></table>');
	});

	it.each([
		// Images from anywhere but http(s), and escapes or comments that hide one.
		'background:url(javascript:alert(1))',
		"background:url('javascript:alert(1)')",
		'background:URL(JaVaScRiPt:alert(1))',
		'background:u\\72l(javascript:alert(1))',
		'background:url(\\6aavascript:alert(1))',
		'background:url(/**/javascript:alert(1))',
		'background-image:url(data:text/html,x)',
		'background-image:url(data:image/svg+xml;base64,PHN2Zz4=)',
		'background-image:url(//evil.example/x.png)',
		'background-image:url(relative.png)',
		'background-image:url(https://example.com/a.png), url(javascript:alert(1))',
		'background-image:url(https://example.com/a.png) expression(alert(1))',
		'background-image:-webkit-image-set(url(javascript:x) 1x)',
		'background-image:element(#x)',
		'background-image:expression(alert(1))',
		'background:expression(alert(1))',
		// Code through other properties.
		'color:expression(alert(1))',
		'color:exp/**/ression(alert(1))',
		'background-color:url(javascript:alert(1))',
		'border:expression(alert(1))',
		'border-color:expression(alert(1))',
		'width:expression(alert(1))',
		'behavior:url(x.htc)',
		'-moz-binding:url(https://evil.example/x.xml)',
		'list-style-type:url(javascript:alert(1))',
		'list-style-image:url(https://evil.example/x.png)',
		'filter:progid:DXImageTransform.Microsoft.AlphaImageLoader(src=x)',
		'cursor:url(https://evil.example/x.cur), auto',
		'content:url(https://evil.example/x)',
		// Covering the page or lying over other content.
		'position:fixed',
		'position:absolute',
		'top:0',
		'inset:0',
		'z-index:9999',
		'transform:scale(100)',
		'opacity:0',
		'float:left',
		'pointer-events:none',
		'margin:-500px',
		'margin:0 0 -500px',
		'margin-top:-500px',
		'margin-left:calc(0px - 500px)',
		'letter-spacing:-500px',
		'text-indent:-500px',
		'display:fixed',
		'mso-hide:all',
		'mso-element:header',
	])('drops the style %s', (style) => {
		expect(sanitizeRawHtml(`<p style="${style}">x</p>`)).toBe('<p>x</p>');
	});

	it.each(['0', '-1', '1e3', '9999999999', '1" onclick="alert(1)', 'javascript:alert(1)'])(
		'drops the list start %s',
		(start) => {
			expect(sanitizeRawHtml(`<ol start='${start}'><li>x</li></ol>`)).toBe('<ol><li>x</li></ol>');
		}
	);

	it('keeps style breakouts inside the attribute', () => {
		const out = sanitizeRawHtml(
			`<p style='background:url("https://example.com/a.png");font-family:"x><img src=x onerror=alert(1)>"'>x</p>`
		);
		expect(out).toBe('<p style="background:url(&quot;https://example.com/a.png&quot;)">x</p>');
	});

	it('still drops style elements and conditional comments with their content', () => {
		expect(
			sanitizeRawHtml('<style>p{color:red}</style><!--[if mso]><table><tr><td><![endif]-->x')
		).toBe('x');
	});

	it('reads a long hostile background once', () => {
		const hostile = `url(https://example.com/${'a'.repeat(20)}) `.repeat(5000);
		expect(sanitizeRawHtml(`<p style="background:${hostile}(">x</p>`)).toBe('<p>x</p>');
	});

	// Backtracking over these would double with every repeat and never end.
	it.each([
		'color:oklab(1)',
		'color:oklch(1)',
		'background:repeating-linear-gradient(red)',
		'background:linear-gradient(oklab(1))',
	])('refuses many repeats of %s without retrying each one', (style) => {
		const [property, value] = style.split(/:(.*)/) as [string, string];
		expect(sanitizeRawHtml(`<p style="${property}:${value.repeat(500)}!">x</p>`)).toBe('<p>x</p>');
		expect(sanitizeRawHtml(`<p style="${style}">x</p>`)).toBe(`<p style="${style}">x</p>`);
	});
});

describe.each([
	['sanitizePersonalHtml', sanitizePersonalHtml],
	['sanitizeForwardedHtml', sanitizeForwardedHtml],
])('%s', (_name, sanitize) => {
	it.each([
		'<scr<script>ipt>alert(1)</scr</script>ipt>',
		'<img src=x onerror="alert(1)">',
		'<a href="java\tscript:alert(1)">x</a>',
		'<a href="data:text/html,<script>alert(1)</script>">x</a>',
		'<svg><animate onbegin="alert(1)"></animate></svg>',
		'<form action="//evil.example"><input name="x"></form>',
		'<meta http-equiv="refresh" content="0;url=//evil.example">',
		'<table background="data:text/html,<script>alert(1)</script>"><tr><td>x</td></tr></table>',
		'<title></title><script>alert(1)</script></title>',
	])('leaves no active content in: %s', (html) => {
		assertNoDanger(sanitize(html));
	});

	it.each([
		'background:url(javascript:alert(1))',
		'background:url(cid:a) url(javascript:alert(1))',
		'background:url(cid:a) expression(alert(1))',
		'background-image:url(cid:a\\"b)',
		'background-image:url("cid:a\')',
		'background-image:url(data:image/svg+xml;base64,PHN2Zz4=)',
		'color:url(cid:a)',
		'position:fixed',
		'z-index:9999',
		'margin:-500px',
	])('drops the style %s', (style) => {
		expect(sanitize(`<p style='${style}'>x</p>`)).toBe('<p>x</p>');
	});

	it('gives nothing an id, and leaves the subject of a whole document out', () => {
		expect(sanitize('<title>Subject</title><p id="app">x</p>')).toBe('<p>x</p>');
	});

	it('gives a linked page no hold on the window it was opened from', () => {
		expect(sanitize('<a href="https://example.com/" target="_blank" rel="opener">x</a>')).toBe(
			'<a href="https://example.com/">x</a>'
		);
	});
});

describe('sanitizePersonalHtml', () => {
	it('keeps nothing that the sent mail would lose', () => {
		const kept = sanitizePersonalHtml(
			'<div dir="rtl" style="border-left:3px solid #ccc;margin:-8px"><font color="red">x</font></div>' +
				'<img src="data:image/png;base64,AA=="><p style="background-image:url(cid:a)">y</p>'
		);
		expect(kept).toBe(
			'<div dir="rtl" style="border-left:3px solid #ccc"><font color="red">x</font></div><img /><p>y</p>'
		);
		expect(sanitizeRawHtml(kept)).toBe(kept);
	});

	it('keeps the class of a quote and none the page around it could style', () => {
		expect(
			sanitizePersonalHtml(
				'<div class="fixed gmail_quote inset-0"><a class="fixed inset-0 z-50">x</a></div>'
			)
		).toBe('<div class="gmail_quote"><a>x</a></div>');
	});
});

describe('sanitizeForwardedHtml', () => {
	it('keeps the class names, for the mail programs that read them', () => {
		const html = '<div class="yahoo_quoted">x</div>';
		expect(sanitizeForwardedHtml(html)).toBe(html);
	});

	it('keeps the pictures that travel with the message', () => {
		const html =
			'<img src="data:image/png;base64,AA==" /><img src="cid:a@example.com" />' +
			'<p style="background:#fff url(&quot;cid:a@example.com&quot;) no-repeat">x</p>';
		expect(sanitizeForwardedHtml(html)).toBe(html);
	});

	it('refuses many repeats of a part without retrying each one', () => {
		const hostile = 'url(cid:a) '.repeat(5000);
		expect(sanitizeForwardedHtml(`<p style="background:${hostile}(">x</p>`)).toBe('<p>x</p>');
	});
});
