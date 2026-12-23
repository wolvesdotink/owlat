import { describe, expect, it } from 'vitest';
import type { EditorBlock } from '@owlat/shared';
import { analyzeEmail, suggestOptimizations } from '../analyzer';
import { getEmailHealthScore } from '../emailHealthScore';
import { renderEmailHtml } from '../renderer';
import { validateBlocks } from '../validator';

/** An email that uses a block as intended draws no warning about Owlat's own markup. */

const block = (type: string, content: object, id = type): EditorBlock =>
	({ id, type, content }) as unknown as EditorBlock;
const text = (content: object = {}) =>
	block('text', {
		html: 'We ship every order within two days, and you can send it back within 30 days.',
		blockType: 'paragraph',
		fontSize: 16,
		textColor: '#333333',
		...content,
	});
const hero = (content: object = {}) =>
	block('hero', {
		backgroundImage: '',
		backgroundPosition: 'center',
		backgroundSize: 'cover',
		height: 300,
		mode: 'fixed-height',
		verticalAlign: 'middle',
		items: [text()],
		...content,
	});
const divider = block('divider', { color: '#dddddd', thickness: 1, width: 100, style: 'solid' });
const container = block('container', {
	items: [text()],
	maxWidth: 80,
	paddingTop: 0,
	paddingRight: 0,
	paddingBottom: 0,
	paddingLeft: 0,
	borderWidth: 0,
	borderColor: '#dddddd',
	borderStyle: 'none',
	borderRadius: 0,
});
const sections = ['one', 'two', 'three'].map((id) => ({ id, title: id, items: [text()] }));
const interactive = [
	block('accordion', { sections }),
	block('menu', {
		items: [{ id: 'm', label: 'Shop', url: 'https://example.com' }],
		hamburgerOnMobile: true,
	}),
	block('video', {
		thumbnailUrl: 'https://example.com/a.png',
		videoUrl: 'https://example.com/v',
		alt: 'Tour',
		width: 100,
		align: 'center',
	}),
	text(),
];

const codes = (blocks: EditorBlock[]) =>
	validateBlocks(blocks, { accessibilityAudit: true }).issues.map((issue) => issue.code);
const advice = (blocks: EditorBlock[]) =>
	getEmailHealthScore(blocks, renderEmailHtml(blocks)).recommendations.map((r) => r.message);

describe('validation', () => {
	it('finds nothing wrong with a plain text email', () => {
		expect(codes([text()])).toEqual([]);
	});

	it('calls an email image-only when it holds an image', () => {
		const image = block('image', {
			src: 'https://example.com/a.png',
			alt: 'a',
			width: 100,
			align: 'center',
		});
		expect(codes([divider, block('spacer', { height: 20 })])).toEqual([]);
		expect(codes([image, block('spacer', { height: 20 })])).toEqual(['EMAIL_IMAGE_ONLY']);
	});

	it('accepts a hero with a colour or gradient for its background', () => {
		expect(codes([hero()])).toEqual(['HERO_NO_BG']);
		expect(codes([hero({ backgroundColor: '#1e3a5f' })])).toEqual([]);
		const stops = [
			{ color: '#000000', position: 0 },
			{ color: '#ffffff', position: 100 },
		];
		expect(codes([hero({ backgroundGradient: { type: 'linear', stops } })])).toEqual([]);
	});

	it('warns about a fluid hero only where Outlook draws it as a shape', () => {
		const fluid = { mode: 'fluid-height', backgroundColor: '#1e3a5f' };
		expect(codes([hero(fluid)])).toEqual([]);
		expect(codes([hero({ ...fluid, backgroundImage: 'https://example.com/a.png' })])).toEqual([
			'OUTLOOK_HERO_FLUID',
		]);
	});

	it('says nothing about a container width Owlat handles', () => {
		expect(codes([container])).toEqual([]);
	});

	it('flags weights Outlook shows differently, and only those', () => {
		expect(codes([text({ fontWeight: 600 })])).toEqual([]);
		expect(codes([text({ fontWeight: 500 })])).toEqual(['OUTLOOK_TEXT_FONT_WEIGHT']);
	});

	it('leaves 12px footers alone', () => {
		expect(codes([text({ fontSize: 12 })])).toEqual([]);
		expect(codes([text({ fontSize: 11 })])).toEqual(['TEXT_SMALL_FONT']);
	});
});

describe('analysis and health score', () => {
	it('does not warn about markup Owlat adds for toggles and for Outlook', () => {
		expect(analyzeEmail(renderEmailHtml(interactive)).warnings).toEqual([]);
	});

	it('still warns about the author’s own hidden, positioned and form markup', () => {
		const own = '<div style="display:none">x</div>'.repeat(6);
		const { warnings, displayNoneCount } = analyzeEmail(
			`${own}<p style="position: absolute">x</p><form><input name="a"></form>`
		);
		expect(displayNoneCount).toBe(4);
		expect(warnings.some((w) => w.includes('display:none'))).toBe(true);
		expect(warnings.some((w) => w.includes('position:absolute'))).toBe(true);
		expect(warnings.some((w) => w.includes('form elements'))).toBe(true);
	});

	it('does not call an email without an image image-only', () => {
		const short = [text({ html: 'Hello' })];
		expect(advice(short)).toEqual([]);
		expect(getEmailHealthScore(short, renderEmailHtml(short)).deliverability).toBe(100);
	});

	it('does not suggest classes for inline styles, which most clients need', () => {
		const many = Array.from({ length: 30 }, (_, i) => ({ ...text(), id: `t${i}` }));
		const suggested = suggestOptimizations(renderEmailHtml(many)).map((s) => s.description);
		expect(suggested.filter((s) => s.includes('CSS classes'))).toEqual([]);
	});
});
