import { describe, expect, it, vi } from 'vitest';
import { normalizePastedHtml, plainTextToHtml } from '../pastedHtml';
import { PASTE_FIXTURES, type PasteFixture } from './pastedHtmlFixtures';

const text = (html: string) => normalizePastedHtml(html, 'text').html;
const inline = (html: string) => normalizePastedHtml(html, 'inline').html;
const blocks = (html: string) => normalizePastedHtml(html, 'blocks').html;

describe('normalizePastedHtml', () => {
	const fixtures = Object.entries(PASTE_FIXTURES) as [string, PasteFixture][];

	it.each(fixtures)('%s: paragraphs, lists and marks for a text block', (_name, fixture) => {
		expect(text(fixture.html)).toBe(fixture.text);
	});

	it.each(fixtures)('%s: one line of text for a heading', (_name, fixture) => {
		expect(inline(fixture.html)).toBe(fixture.inline ?? fixture.text);
	});

	it.each(fixtures)('%s: normalising the result again changes nothing', (_name, fixture) => {
		expect(text(fixture.text)).toBe(fixture.text.trim());
	});

	it('keeps a variable chip and drops what the browser added to it', () => {
		const chip =
			'<span class="variable-tag" contenteditable="false" data-variable="firstName">{{firstName}}</span>';
		const copied = chip.replace('<span ', '<span style="color: rgb(1, 2, 3); display: inline" ');
		expect(text(`Hi <b>${copied}</b>!`)).toBe(`Hi <strong>${chip}</strong>!`);
		expect(inline(`<p>Hi ${copied}</p>`)).toBe(`Hi ${chip}`);
	});

	it('keeps links mail can open and drops the others, not their text', () => {
		const kept = ['https://a.example', 'mailto:a@example.com', 'tel:+491', '{{unsubscribeUrl}}'];
		for (const href of kept) {
			expect(text(`<a href="${href}">x</a>`)).toBe(`<a href="${href}">x</a>`);
		}
		for (const href of [
			'javascript:alert(1)',
			'file:///C:/a.docx',
			'#_Toc1',
			'/about',
			'//a.example',
		]) {
			expect(text(`<a href="${href}">x</a>`)).toBe('x');
		}
	});

	it('leaves out pictures a mail cannot load, and says how many', () => {
		const html =
			'<p>a<img src="file:///C:/clip_image001.png"><img src="data:image/png;base64,AA"><img src="https://example.com/a.png" alt="A" width="40"></p>';
		expect(normalizePastedHtml(html, 'text')).toEqual({
			html: 'a<img src="https://example.com/a.png" alt="A" width="40" style="max-width:100%">',
			droppedImages: 2,
		});
		expect(normalizePastedHtml(html, 'inline')).toEqual({ html: 'a', droppedImages: 3 });
	});

	it('writes the size a stylesheet gave a picture', () => {
		expect(
			text('<img src="https://example.com/a.png" width="900" style="width: 120.4px; height: auto">')
		).toBe('<img src="https://example.com/a.png" alt="" width="120" style="max-width:100%">');
	});

	it('leaves out tracking pixels and hidden text', () => {
		expect(
			normalizePastedHtml(
				'<div style="display:none">preheader</div>x<img src="https://example.com/o.gif" width="1" height="1">',
				'text'
			)
		).toEqual({ html: 'x', droppedImages: 0 });
	});

	it('closes a list where the numbering starts again', () => {
		expect(text('<ol><li>a</li></ol><ol><li>b</li></ol>')).toBe(
			'<ol><li>a</li></ol><ol><li>b</li></ol>'
		);
	});

	it('counts on in a list that text interrupts', () => {
		const html = '<ol><li>a</li></ol><p>x</p><ol start="2"><li>b</li><li>c</li></ol>';
		expect(text(html)).toBe(html);
		expect(text('<ol start="-4"><li>a</li></ol>')).toBe('<ol><li>a</li></ol>');
	});

	it('counts on after a picture splits an item list into blocks', () => {
		expect(
			normalizePastedHtml(
				'<ol><li>a<img src="https://example.com/a.png"></li><li>b</li></ol>',
				'blocks'
			).html
		).toBe(
			'<ol><li>a</li></ol><img src="https://example.com/a.png" alt=""><ol start="2"><li>b</li></ol>'
		);
	});

	it('counts on where a Word list does', () => {
		const word = (marker: string, html: string) =>
			`<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>${marker}<span>&nbsp;&nbsp;</span></span>${html}</p>`;
		expect(
			text(`${word('1.', 'a')}${word('2.', 'b')}<p>x</p>${word('3.', 'c')}${word('4.', 'd')}`)
		).toBe('<ol><li>a</li><li>b</li></ol><p>x</p><ol start="3"><li>c</li><li>d</li></ol>');
		const mail = (marker: string, html: string) =>
			`<p class="MsoListParagraph" style="margin-left:36pt;text-indent:-18pt">${marker}&nbsp;&nbsp; ${html}</p>`;
		expect(text(mail('(12)', 'l') + mail('(13)', 'm'))).toBe(
			'<ol start="12"><li>l</li><li>m</li></ol>'
		);
	});

	it('keeps an empty numbered item, so the ones after it keep their number', () => {
		expect(text('<ol><li>a</li><li></li><li>c</li></ol>')).toBe(
			'<ol><li>a</li><li></li><li>c</li></ol>'
		);
	});

	it('joins the paragraphs of one list item', () => {
		expect(text('<ul><li><p>a</p><p>b</p></li></ul>')).toBe('<ul><li>a<br>b</li></ul>');
	});

	it('takes a typed marker off the first line of its item only', () => {
		const item = (style: string, html: string) =>
			`<p class="m_1MsoListParagraph" style="margin-left:36pt${style}">${html}</p>`;
		expect(
			text(item(';text-indent:-18pt', '1.&nbsp;&nbsp; First') + item('', '10 apples<br>1.5 kg'))
		).toBe('<ol><li>First<br>10 apples<br>1.5 kg</li></ol>');
		expect(text(item(';text-indent:-18pt', 'iv)&nbsp;&nbsp; Fourth'))).toBe(
			'<ol><li>Fourth</li></ol>'
		);
	});

	it.each(['§', '\uf0a7'])('takes off the square bullet Word types as %j in Wingdings', (glyph) => {
		expect(
			text(
				`<p class="m_1MsoListParagraph" style="margin-left:36pt;text-indent:-18pt"><span style="font-family:Wingdings">${glyph}<span>&nbsp;&nbsp;&nbsp;</span></span>Item</p>`
			)
		).toBe('<ul><li>Item</li></ul>');
	});

	it.each(['Yes.\u00a0 We agree.', 'Ders.\u00a0 Das Buch (2020)', 'Mix)\u00a0 it'])(
		'does not take the first word of %j for a list number',
		(line) => {
			expect(text(`<p class=MsoListParagraph style="text-indent:-18pt">${line}</p>`)).toBe(line);
		}
	);

	it('continues an item after the list nested in it', () => {
		const html = '<ol><li>One<ul><li>x</li></ul>tail</li><li>Two</li></ol>';
		expect(text(html)).toBe(html);
	});

	it('keeps a numbered Word heading a heading', () => {
		expect(
			text(
				"<h1 style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>1<span>&nbsp;&nbsp;</span></span>Intro</h1><p class=MsoNormal>Text</p>"
			)
		).toBe('<h1>Intro</h1><p>Text</p>');
	});

	it('keeps words apart that only a line break in the source separates', () => {
		expect(text('<!--StartFragment--><b>Hello</b>\n<i>World</i><!--EndFragment-->\n')).toBe(
			'<strong>Hello</strong> <em>World</em>'
		);
	});

	it('keeps a mark that a style inherits', () => {
		expect(text('<strong><span style="font-weight:inherit">x</span></strong>')).toBe(
			'<strong>x</strong>'
		);
		expect(text('<em style="font-style:var(--slant)">y</em>')).toBe('<em>y</em>');
	});

	it.each(['🇩🇪', '1️⃣', '👩‍👩‍👧', '👍🏽'])('takes a picture of the emoji %s as the emoji', (emoji) => {
		expect(text(`Hi <img src="https://example.com/e.png" alt="${emoji}">`)).toBe(`Hi ${emoji}`);
	});

	it('keeps the symbol a Wingdings letter stood for', () => {
		expect(text('Thanks <span style="font-family:Wingdings">J</span>')).toBe('Thanks ☺');
	});

	it('unwraps a layout table into its paragraphs', () => {
		expect(
			text('<table role="presentation"><tr><td><h1>A</h1></td><td><p>b</p></td></tr></table>')
		).toBe('<h1>A</h1><p>b</p>');
	});

	it('keeps the columns of a table with merged cells in place', () => {
		expect(
			text(
				'<table><tr><td rowspan="2">A</td><td>b</td></tr><tr><td>c</td></tr><tr><td colspan="2">d</td><td>e</td></tr></table>'
			)
		).toBe('<p>A | b</p><p> | c</p><p>d |  | e</p>');
	});

	it('keeps the caption of a table and leaves out its hidden rows', () => {
		expect(
			text(
				'<table><caption>Prices</caption><tr><td>a</td><td>1</td></tr><tr style="display:none"><td>secret</td><td>0</td></tr><tr><td>b</td><td style="display:none">x</td><td>2</td></tr><tbody style="display:none"><tr><td>more</td><td>3</td></tr></tbody></table>'
			)
		).toBe('<p>Prices</p><p>a | 1</p><p>b | 2</p>');
	});

	it('keeps the pictures a table lays out next to text', () => {
		const row = (name: string) =>
			`<tr><td><img src="https://example.com/${name}.png"></td><td>${name}</td></tr>`;
		expect(normalizePastedHtml(`<table>${row('a')}${row('b')}</table>`, 'blocks')).toEqual({
			html: '<img src="https://example.com/a.png" alt=""><p>a</p><img src="https://example.com/b.png" alt=""><p>b</p>',
			droppedImages: 0,
		});
	});

	it.each(['width="23"', 'style="width: 16px; height: 16px;"', 'style="width: 1.25rem"'])(
		'keeps the rows of a table with icons in it, sized by %s',
		(size) => {
			const row = (name: string) =>
				`<tr><td><img src="https://example.com/${name}.png" ${size}> ${name}</td><td>1</td></tr>`;
			expect(normalizePastedHtml(`<table>${row('a')}${row('b')}</table>`, 'text')).toEqual({
				html: '<p>a | 1</p><p>b | 1</p>',
				droppedImages: 2,
			});
		}
	);

	it('hands the canvas its rules, blank lines, pictures and tables apart', () => {
		expect(
			blocks(
				'<div>a</div><div><br></div><div>b<img src="https://example.com/a.png">c</div><hr>' +
					'<table><tr><th>N</th><th>C</th></tr><tr><td><p>A &amp; B</p></td><td><b>O</b></td></tr></table>'
			)
		).toBe(
			'<p>a</p><br><p>b</p><img src="https://example.com/a.png" alt=""><p>c</p><hr>' +
				'<table><tr><td>N</td><td>C</td></tr><tr><td>A &amp; B</td><td>O</td></tr></table>'
		);
	});

	it('reads plain text as lines and paragraphs', () => {
		const pasted = plainTextToHtml('Hi {{firstName}},\r\n\r\n1 < 2\nend\n');
		expect(text(pasted)).toBe('<p>Hi {{firstName}},</p><p>1 &lt; 2<br>end</p>');
		expect(inline(pasted)).toBe('Hi {{firstName}},<br>1 &lt; 2<br>end');
	});

	it('does work in proportion to the length of the paste', () => {
		const reads = (paragraphs: number) => {
			const unit =
				'<p class=MsoNormal>Some <b>bold</b> text</p><ul><li>a<ul><li>b</li></ul></li></ul><table><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>';
			const html = unit.repeat(paragraphs);
			const attributes = vi.spyOn(Element.prototype, 'getAttribute');
			const queries = vi.spyOn(Element.prototype, 'querySelectorAll');
			text(html);
			const count = attributes.mock.calls.length + queries.mock.calls.length;
			vi.restoreAllMocks();
			return count;
		};
		const [small, middle, large] = [reads(50), reads(100), reads(150)];
		expect(middle! - small!).toBeGreaterThan(0);
		expect(large! - middle!).toBe(middle! - small!);
	});
});
