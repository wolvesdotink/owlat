import type { EditorBlock } from '@owlat/shared';
import { describe, expect, it } from 'vitest';
import { renderPlainMail } from '../plainMail';
import { renderBlockFragment, renderCanvasBlock, renderEmailHtml } from '../renderer';
import type { RenderOptions } from '../types';

/** The colour notations of an email, as Outlook on Windows and as other clients get them. */

const text = (html: string, content: object = {}) => ({
	id: 't',
	type: 'text',
	content: { html, blockType: 'paragraph', fontSize: 16, textColor: '#333333', ...content },
});
const button = (content: object = {}) => ({
	id: 'b',
	type: 'button',
	content: {
		text: 'Shop',
		url: 'https://example.com',
		backgroundColor: '#1e3a5f',
		textColor: '#ffffff',
		align: 'center',
		borderRadius: 0,
		paddingX: 24,
		paddingY: 12,
		...content,
	},
});
const container = (items: unknown[], content: object = {}) => ({
	id: 'c',
	type: 'container',
	content: { items, ...content },
});
const hero = (content: object = {}, items: unknown[] = [text('Hi')]) => ({
	id: 'h',
	type: 'hero',
	content: { height: 300, mode: 'fixed-height', verticalAlign: 'middle', items, ...content },
});

const render = (block: unknown, options: RenderOptions = {}) =>
	renderEmailHtml([block as EditorBlock], options);
const outlook = (block: unknown, options: RenderOptions = {}) =>
	render(block, { ...options, targetClient: 'outlookDesktop' });

/** The markup in the conditional comments for Outlook on Windows. */
const wordMarkup = (html: string): string =>
	[...html.matchAll(/<!--\[if (?:gte )?mso[^\]]*\]>([\s\S]*?)<!\[endif\]-->/g)]
		.map((match) => match[1])
		.join('\n');

const bodyOf = (html: string): string => html.slice(html.indexOf('<body'));
const rawHtml = (html: string) => ({ id: 'r', type: 'rawHtml', content: { html } });

describe('a solid colour', () => {
	it.each([
		['rgb(30, 58, 95)', '#1e3a5f'],
		['rgb(30 58 95)', '#1e3a5f'],
		['rgba(30,58,95,1)', '#1e3a5f'],
		['hsl(214, 52%, 24.5%)', '#1e3a5f'],
		['#1e3a5fff', '#1e3a5f'],
		['#abc', '#aabbcc'],
		['#abcf', '#aabbcc'],
		['Navy', '#000080'],
	])('%s is written as %s everywhere', (color, hex) => {
		const html = render(
			button({ backgroundColor: color, buttonBorderColor: color, buttonBorderWidth: 2 })
		);
		expect(html).not.toContain(color);
		expect(html).toContain(`background-color:${hex}`);
		expect(html).toContain(`2px solid ${hex}`);
		expect(wordMarkup(html)).toContain(`bgcolor="${hex}"`);
	});

	it('is hex in the VML shape too', () => {
		const vml = wordMarkup(
			render(
				button({
					borderRadius: 8,
					buttonWidth: '200px',
					backgroundColor: 'hsl(0, 100%, 50%)',
					buttonBorderColor: 'teal',
					buttonBorderWidth: 1,
				})
			)
		);
		expect(vml).toContain('fillcolor="#ff0000"');
		expect(vml).toContain('strokecolor="#008080"');
	});

	it('is hex in the theme, in pasted HTML and in inlined custom CSS', () => {
		const pasted = '<p style="color:navy;border:1px solid rgb(1, 2, 3)" class="note">Hi</p>';
		const html = render(text(pasted), {
			theme: { backgroundColor: 'whitesmoke', linkColor: 'hsl(0, 100%, 50%)' },
			customCss: '.note{background-color:gold}',
		});
		expect(html).toContain('background-color:#f5f5f5');
		expect(html).toContain('color:#ff0000');
		expect(html).toContain('color:#000080');
		expect(html).toContain('1px solid #010203');
		expect(bodyOf(html)).toContain('background-color:#ffd700');
	});

	it('is hex in dark mode', () => {
		const html = render(text('Hi', { darkBackgroundColor: 'navy', darkTextColor: '#fffc' }), {
			theme: { darkModeBackgroundColor: 'rgb(10, 20, 30)' },
		});
		expect(html).toContain('--dark-bg:#000080');
		expect(html).toContain('--dark-text:rgba(255,255,255,0.8)');
		expect(html).toContain('#0a141e');
	});

	it('leaves what is not a colour as it is', () => {
		const customCss = '.a{color:windowtext;border-color:var(--navy);font-family:Navy}';
		const html = render(rawHtml('<p class="a">navy</p>'), { customCss });
		expect(html).toContain(
			'style="color:windowtext;border-color:var(--navy);font-family:Navy">navy'
		);
		expect(render(text('Hi', { textColor: '{{ red }}' }))).toContain('color:{{ red }};');
		const garbage = text('Hi', { textColor: 'red" onload="x', fontFamily: 'Navy' });
		expect(render(garbage)).toContain('color:red&quot; onload=&quot;x;');
	});
});

describe('a see-through colour', () => {
	it('keeps a button in Outlook on Windows, blended with the page', () => {
		const html = outlook(
			button({ backgroundColor: 'rgba(0,0,0,0.5)', textColor: 'rgba(255,255,255,0.8)' }),
			{ theme: { backgroundColor: '#ffffff' } }
		);
		expect(html).toContain('bgcolor="#808080"');
		expect(html).toContain('background-color:#808080');
		// 80% white on the grey the button became.
		expect(html).toContain('color:#e6e6e6');
		expect(html).not.toContain('rgba(');
	});

	it('is blended in the VML shape, its border and its gradient', () => {
		const vml = wordMarkup(
			render(
				button({
					borderRadius: 8,
					buttonWidth: '200px',
					backgroundColor: 'rgba(0,0,0,0.5)',
					buttonBorderColor: '#ff000080',
					buttonBorderWidth: 1,
					backgroundGradient: {
						direction: 'to right',
						stops: [
							{ color: 'transparent', position: 0 },
							{ color: 'rgba(0,0,255,0.5)', position: 100 },
						],
					},
				})
			)
		);
		expect(vml).toContain('fillcolor="#808080"');
		expect(vml).toContain('strokecolor="#ff7f7f"');
		expect(vml).toContain('color="#ffffff" color2="#8080ff"');
	});

	it('is written after its solid colour for the clients that read it', () => {
		const html = render(text('Hi', { backgroundColor: '#00000080', textColor: '#ffffffcc' }));
		expect(html).toContain('background-color:#7f7f7f;background-color:rgba(0,0,0,0.502)');
		expect(html).toContain('color:#e5e5e5;color:rgba(255,255,255,0.8)');
	});

	it('blends with the surface it sits on, at any depth', () => {
		const html = render(
			container([text('Hi', { backgroundColor: 'rgba(255,255,255,0.5)', textColor: '#0000' })], {
				backgroundColor: '#000000',
				borderWidth: 1,
				borderStyle: 'solid',
				borderColor: 'rgba(255,0,0,0.5)',
			})
		);
		expect(html).toContain('background-color:#808080;background-color:rgba(255,255,255,0.5)');
		expect(html).toContain('1px solid #800000;border:1px solid rgba(255,0,0,0.5)');
		expect(html).toContain('color:transparent');
	});

	it('leaves the fallback an author wrote, and is not written twice', () => {
		const pasted =
			'<p style="background-color:#123456;background-color:rgba(1,2,3,0.5);color:rgba(0,0,0,.5)">x</p>';
		const html = render(rawHtml(pasted));
		expect(html).toContain(
			'<p style="background-color:#123456;background-color:rgba(1,2,3,0.5);color:#091a2b;color:rgba(0,0,0,0.5)">'
		);
	});

	it('gets its solid colour behind a keyword that is no colour', () => {
		const pasted =
			'<p style="background:none;background-color:rgba(0,0,0,.5);color:inherit;color:rgba(0,0,0,.5)">x</p>';
		expect(render(rawHtml(pasted))).toContain(
			'background:none;background-color:#808080;background-color:rgba(0,0,0,0.5);color:inherit;color:#404040;color:rgba(0,0,0,0.5)'
		);
	});

	it('keeps !important on both', () => {
		const html = render(rawHtml('<p style="color:rgba(0,0,0,.5)!important">x</p>'));
		expect(html).toContain('color:#808080 !important;color:rgba(0,0,0,0.5) !important');
	});

	it('goes back to the surface around an element after it', () => {
		const pasted =
			'<div style="background-color:#000000"><p>a<br>b</p></div><p style="color:rgba(0,0,0,.5)">x</p>';
		expect(render(rawHtml(pasted))).toContain('color:#808080;color:rgba(0,0,0,0.5)');
	});

	it('is hex in a bgcolor attribute, and none when nothing is painted', () => {
		const table = (color: string) =>
			render(rawHtml(`<table><tr><td bgcolor="${color}">x</td></tr></table>`));
		expect(table('rgba(0,0,0,0.5)')).toContain('<td bgcolor="#808080">');
		expect(table('transparent')).toContain('<td>x');
	});

	it('reaches a plain mail and a block fragment, but not the canvas', () => {
		const block = text('Hi', { textColor: 'rgba(0,0,0,0.5)' }) as unknown as EditorBlock;
		const both = 'color:#808080;color:rgba(0,0,0,0.5)';
		expect(renderPlainMail('<p style="color:rgba(0,0,0,0.5)">Hi</p>', {})).toContain(both);
		expect(renderBlockFragment(block)).toContain(both);
		expect(renderCanvasBlock(block)).not.toContain('#808080');
	});
});

describe('a see-through colour over a picture', () => {
	const picture = { backgroundImage: 'https://example.com/hero.jpg' };

	it('leaves the picture of a hero with an overlay visible in Outlook on Windows', () => {
		const block = hero({ ...picture, overlayColor: 'rgba(0,0,0,0.6)' });
		expect(render(block)).toContain(
			'background-color:transparent;background-color:rgba(0,0,0,0.6)'
		);
		expect(outlook(block)).toContain('hero.jpg');
		expect(outlook(block)).toContain('style="background-color:transparent;height:100%"');
	});

	it('is blended when the hero has no picture', () => {
		expect(outlook(hero({ overlayColor: 'rgba(0,0,0,0.6)' }))).toContain(
			'background-color:#666666'
		);
	});

	it('is its own colour for text and a mostly solid fill, and nothing for a faint fill', () => {
		const items = [
			text('a', { textColor: 'rgba(255,0,0,0.3)' }),
			button({ backgroundColor: 'rgba(0,0,255,0.5)' }),
			text('b', { backgroundColor: 'rgba(0,255,0,0.3)' }),
		];
		const html = render(hero(picture, items));
		expect(html).toContain('color:#ff0000;color:rgba(255,0,0,0.3)');
		expect(wordMarkup(html)).toContain('bgcolor="#0000ff"');
		expect(html).toContain('style="background-color:rgba(0,255,0,0.3)"');
	});

	it('is never black where it is fully transparent', () => {
		const shape = button({
			borderRadius: 8,
			buttonWidth: '200px',
			buttonBorderWidth: 1,
			buttonBorderColor: 'transparent',
			backgroundGradient: {
				direction: 'to right',
				stops: [
					{ color: 'transparent', position: 0 },
					{ color: '#0000ff', position: 100 },
				],
			},
		});
		const vml = wordMarkup(render(hero(picture, [shape])));
		expect(vml).toContain('stroked="false"');
		expect(vml).toContain('color="#0000ff" color2="#0000ff"');
		expect(vml).not.toContain('#000000');
	});

	it('is blended once where the picture is a container’s and does not load', () => {
		const block = container([text('Hi')], { ...picture, backgroundColor: 'rgba(0,0,0,0.5)' });
		expect(wordMarkup(render(block))).toMatch(/<v:fill [^>]*color="#808080"/);
	});

	it('leaves a faint VML shape unfilled', () => {
		const faint = button({
			borderRadius: 8,
			buttonWidth: '200px',
			backgroundColor: 'rgba(0,0,255,0.2)',
		});
		expect(wordMarkup(render(hero(picture, [faint])))).toMatch(/<v:roundrect [^>]*filled="false"/);
	});
});
