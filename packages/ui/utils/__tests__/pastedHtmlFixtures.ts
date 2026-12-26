/**
 * Clipboard HTML as other programs write it, and what a paragraph text block
 * should hold after pasting it. Written by hand after published samples of each
 * program's clipboard, shortened to the markup that matters; none is a
 * recording. The unit test runs the normaliser over them, and the browser test
 * in apps/web pastes some of them into the real builder.
 */
export interface PasteFixture {
	html: string;
	/** What a paragraph block gets. */
	text: string;
	/** What a heading gets, where the source holds more than one line. */
	inline?: string;
}

const wordMarker = (glyph: string, font: string) =>
	`<![if !supportLists]><span style='font-family:${font};mso-fareast-font-family:${font};mso-bidi-font-family:${font}'><span style='mso-list:Ignore'>${glyph}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;\n</span></span></span><![endif]>`;

export const PASTE_FIXTURES = {
	wordWindows: {
		html: `<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word">
<head><meta name=Generator content="Microsoft Word 15">
<!--[if gte mso 9]><xml><w:WordDocument><w:View>Normal</w:View></w:WordDocument></xml><![endif]-->
<style><!-- p.MsoNormal {mso-style-unhide:no; margin:0cm; font-size:11.0pt;} --></style></head>
<body lang=EN-GB style='tab-interval:36.0pt;word-wrap:break-word'>
<!--StartFragment-->
<h2>Spring <span class=SpellE>offer</span><o:p></o:p></h2>
<p class=MsoNormal>Hello <b style='mso-bidi-font-weight:normal'>{{first<span
class=SpellE>Name</span>}}</b>, this is <i>new</i>, <u>nice</u> and
<s>old</s>.<o:p></o:p></p>
<p class=MsoNormal><o:p>&nbsp;</o:p></p>
<p class=MsoListParagraphCxSpFirst style='text-indent:-18.0pt;mso-list:l0 level1 lfo1'>${wordMarker('·', 'Symbol')}First <span style='color:#C00000'>red</span><o:p></o:p></p>
<p class=MsoListParagraphCxSpMiddle style='margin-left:72.0pt;text-indent:-18.0pt;mso-list:l0 level2 lfo1'>${wordMarker('o', '"Courier New"')}Nested<o:p></o:p></p>
<p class=MsoListParagraphCxSpLast style='text-indent:-18.0pt;mso-list:l0 level1 lfo1'>${wordMarker('·', 'Symbol')}Second<o:p></o:p></p>
<p class=MsoNormal>See <a href="https://example.com/a?x=1&amp;y=2"><span style='color:blue'>the page</span></a>.</p>
<!--EndFragment-->
</body></html>`,
		text:
			'<h2>Spring offer</h2>' +
			'<p>Hello <strong>{{firstName}}</strong>, this is <em>new</em>, <u>nice</u> and <s>old</s>.</p>' +
			'<ul><li>First red<ul><li>Nested</li></ul></li><li>Second</li></ul>' +
			'<p>See <a href="https://example.com/a?x=1&amp;y=2">the page</a>.</p>',
		inline:
			'Spring offer<br>Hello <strong>{{firstName}}</strong>, this is <em>new</em>, <u>nice</u> and <s>old</s>.<br>' +
			'First red<br>Nested<br>Second<br>See <a href="https://example.com/a?x=1&amp;y=2">the page</a>.',
	},
	wordMac: {
		html: `<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><meta name=Generator content="Microsoft Word 15"></head>
<body lang=en-DE style='tab-interval:.5in'><!--StartFragment-->
<p class=MsoListParagraphCxSpFirst style='text-indent:-.25in;mso-list:l1 level1 lfo2'>${wordMarker('1.', 'Calibri')}<span lang=EN-US>One</span></p>
<p class=MsoListParagraphCxSpMiddle style='margin-left:1.0in;text-indent:-.25in;mso-list:l1 level2 lfo2'>${wordMarker('a.', 'Calibri')}<span lang=EN-US>Inner</span></p>
<p class=MsoListParagraphCxSpLast style='text-indent:-.25in;mso-list:l1 level1 lfo2'>${wordMarker('2.', 'Calibri')}<span lang=EN-US>Two</span></p>
<!--EndFragment--></body></html>`,
		text: '<ol><li>One<ol><li>Inner</li></ol></li><li>Two</li></ol>',
		inline: 'One<br>Inner<br>Two',
	},
	/** A Word list that has been through a mail program: `mso-list` is gone, the glyphs are not. */
	wordThroughMail: {
		html: `<div><p class="m_12MsoListParagraph" style="margin-left:36.0pt;text-indent:-18.0pt"><span style="font-family:Symbol">·<span style="font:7.0pt &quot;Times New Roman&quot;">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; </span></span>Apples<u></u><u></u></p>
<p class="m_12MsoListParagraph" style="margin-left:72.0pt;text-indent:-18.0pt"><span style="font-family:&quot;Courier New&quot;">o<span style="font:7.0pt &quot;Times New Roman&quot;">&nbsp;&nbsp; </span></span>Green ones</p></div>`,
		text: '<ul><li>Apples<ul><li>Green ones</li></ul></li></ul>',
		inline: 'Apples<br>Green ones',
	},
	googleDocs: {
		html: `<meta charset='utf-8'><b style="font-weight:normal;" id="docs-internal-guid-0a1b2c3d"><h1 dir="ltr" style="line-height:1.38;margin-top:20pt;margin-bottom:6pt;"><span style="font-size:20pt;font-family:Arial,sans-serif;color:#000000;font-weight:400;font-style:normal;text-decoration:none;vertical-align:baseline;white-space:pre-wrap;">News</span></h1><p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;"><span style="font-size:11pt;font-weight:400;white-space:pre-wrap;">Plain </span><span style="font-size:11pt;font-weight:700;white-space:pre-wrap;">bold</span><span style="font-size:11pt;font-style:italic;white-space:pre-wrap;"> italic</span><span style="font-size:0.6em;vertical-align:super;white-space:pre-wrap;">2</span></p><br><ul style="margin-top:0;margin-bottom:0;padding-inline-start:48px;"><li dir="ltr" style="list-style-type:disc;" aria-level="1"><p dir="ltr" role="presentation"><span style="font-weight:400;white-space:pre-wrap;">Milk</span></p></li><ul style="margin-top:0;"><li dir="ltr" style="list-style-type:circle;" aria-level="2"><p dir="ltr" role="presentation"><span style="white-space:pre-wrap;">Oat</span></p></li></ul></ul><p dir="ltr"><a href="https://example.com/" style="text-decoration:none;"><span style="color:#1155cc;text-decoration:underline;white-space:pre-wrap;">Link</span></a></p></b><br class="Apple-interchange-newline">`,
		text:
			'<h1>News</h1><p>Plain <strong>bold</strong><em> italic</em><sup>2</sup></p>' +
			'<ul><li>Milk<ul><li>Oat</li></ul></li></ul><p><a href="https://example.com/">Link</a></p>',
		inline:
			'News<br>Plain <strong>bold</strong><em> italic</em><sup>2</sup><br>Milk<br>Oat<br><a href="https://example.com/">Link</a>',
	},
	googleSheetsCell: {
		html: `<google-sheets-html-origin><style type="text/css"><!--td {border: 1px solid #cccccc;}br {mso-data-placement:same-cell;}--></style><span style="font-size:10pt;font-family:Arial;font-weight:bold;" data-sheets-root="1">Total</span></google-sheets-html-origin>`,
		text: '<strong>Total</strong>',
	},
	googleSheetsRange: {
		html: `<google-sheets-html-origin><style type="text/css"><!--td {border: 1px solid #cccccc;}--></style><table xmlns="http://www.w3.org/1999/xhtml" cellspacing="0" cellpadding="0" dir="ltr" border="1" data-sheets-root="1"><colgroup><col width="100"/><col width="100"/></colgroup><tbody><tr style="height:21px;"><td style="font-weight:bold;">Name</td><td style="font-weight:bold;">City</td></tr><tr style="height:21px;"><td>Ada</td><td><a class="in-cell-link" href="https://example.com/oslo">Oslo</a></td></tr></tbody></table></google-sheets-html-origin>`,
		text: '<p><strong>Name</strong> | <strong>City</strong></p><p>Ada | <a href="https://example.com/oslo">Oslo</a></p>',
		inline:
			'<strong>Name</strong> | <strong>City</strong><br>Ada | <a href="https://example.com/oslo">Oslo</a>',
	},
	excel: {
		html: `<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><meta name=ProgId content=Excel.Sheet><style><!-- .xl65 {font-weight:700;} --></style></head><body link="#0563C1"><table border=0 cellpadding=0 cellspacing=0 width=128 style='border-collapse:collapse'><!--StartFragment--><col width=64 span=2><tr height=20><td height=20 class=xl65 width=64>Item</td><td width=64>Price</td></tr><tr height=20><td height=20>Tea</td><td align=right>3.50</td></tr><!--EndFragment--></table></body></html>`,
		text: '<p>Item | Price</p><p>Tea | 3.50</p>',
		inline: 'Item | Price<br>Tea | 3.50',
	},
	chromeWebPage: {
		html: `<meta charset='utf-8'><h3 style="color: oklch(0.21 0.034 264.665); font-size: 1.25rem;">Why it matters</h3><p style="box-sizing: border-box; color: oklch(0.21 0.034 264.665); font-family: ui-sans-serif; font-size: 1rem; --tw-ring: 0;"><font color="red">Read</font> the <a href="https://example.com/r?u=https%3A%2F%2Fexample.org&amp;utm_source=x" class="text-blue-600" target="_blank" onclick="track()">report</a> <strong>today</strong>.</p><p style="text-align:center">Bye<script>alert(1)</script></p>`,
		text: '<h3>Why it matters</h3><p>Read the <a href="https://example.com/r?u=https%3A%2F%2Fexample.org&amp;utm_source=x">report</a> <strong>today</strong>.</p><p>Bye</p>',
		inline:
			'Why it matters<br>Read the <a href="https://example.com/r?u=https%3A%2F%2Fexample.org&amp;utm_source=x">report</a> <strong>today</strong>.<br>Bye',
	},
	/** A few words from the middle of a sentence: the spaces around them are text. */
	chromeSelection: {
		html: `<html>\n<body>\n<!--StartFragment--><span style="color: rgb(32, 33, 34); font-size: 14px; display: inline !important; float: none;"> and<span> </span></span><b style="color: rgb(32, 33, 34);">more</b><!--EndFragment-->\n</body>\n</html>`,
		text: ' and <strong>more</strong>',
	},
	safariWebPage: {
		html: `<span style="caret-color: rgb(0, 0, 0); color: rgb(0, 0, 0); font-size: medium;">From<span class="Apple-converted-space">&nbsp;</span></span><b style="caret-color: rgb(0, 0, 0);">Safari</b>`,
		text: 'From <strong>Safari</strong>',
	},
	appleMail: {
		html: `<meta charset="UTF-8"><div style="caret-color: rgb(0, 0, 0); font-family: Helvetica;" class="">Hi Ada,</div><div class=""><br class=""></div><div class="">see you at <i class="">ten</i></div><div class="">in the hall.</div><br class="Apple-interchange-newline">`,
		text: '<p>Hi Ada,</p><p>see you at <em>ten</em><br>in the hall.</p>',
		inline: 'Hi Ada,<br>see you at <em>ten</em><br>in the hall.',
	},
	gmail: {
		html: `<meta charset='utf-8'><div dir="ltr"><div>Thanks!</div><div><br></div><ul><li style="margin-left:15px">One</li><li style="margin-left:15px">Two <img data-emoji="🎉" alt="🎉" class="an1" src="https://fonts.gstatic.com/s/e/notoemoji/16.0/1f389/72.png"></li></ul><div>Bye<br><br>Ada</div></div>`,
		text: '<p>Thanks!</p><ul><li>One</li><li>Two 🎉</li></ul><p>Bye</p><p>Ada</p>',
		inline: 'Thanks!<br>One<br>Two 🎉<br>Bye<br>Ada',
	},
	outlookWeb: {
		html: `<div class="ListContainerWrapper SCXW1"><ul class="BulletListStyle1" role="list"><li role="listitem" data-leveltext="" data-font="Symbol" data-listid="1" data-aria-level="1"><p class="Paragraph" paraid="1"><span data-contrast="auto" class="TextRun"><span class="NormalTextRun">Alpha</span></span><span class="EOP" data-ccp-props="{}">&nbsp;</span></p></li></ul></div><div class="ListContainerWrapper SCXW1"><ul class="BulletListStyle2" role="list"><li role="listitem" data-listid="1" data-aria-level="2"><p class="Paragraph"><span class="TextRun">Beta</span><span class="EOP">&nbsp;</span></p></li></ul></div><div class="ListContainerWrapper"><ol class="NumberListStyle1" start="1"><li data-aria-level="1"><p>Uno</p></li></ol></div><div class="ListContainerWrapper"><ol class="NumberListStyle1" start="2"><li data-aria-level="1"><p>Due</p></li></ol></div>`,
		text: '<ul><li>Alpha<ul><li>Beta</li></ul></li></ul><ol><li>Uno</li><li>Due</li></ol>',
		inline: 'Alpha<br>Beta<br>Uno<br>Due',
	},
	notion: {
		html: `<meta charset='utf-8'><h2>Plan</h2>\n<p>Do <strong>this</strong> and <code>that</code></p>\n<ul>\n<li>A<ul>\n<li>B</li>\n</ul>\n</li>\n</ul>\n<hr>\n<p>End</p>\n<!-- notionvc: 0a1b -->`,
		text: '<h2>Plan</h2><p>Do <strong>this</strong> and <code>that</code></p><ul><li>A<ul><li>B</li></ul></li></ul><p>End</p>',
		inline: 'Plan<br>Do <strong>this</strong> and <code>that</code><br>A<br>B<br>End',
	},
} satisfies Record<string, PasteFixture>;
