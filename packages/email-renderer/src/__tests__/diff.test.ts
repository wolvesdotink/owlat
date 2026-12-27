import { describe, it, expect } from 'vitest';
import { diffEmails } from '../diff';
import type { EmailDiff, EmailDiffChange } from '../diff';
import { renderEmailHtml } from '../renderer';
import type { EditorBlock } from '@owlat/shared';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Wrap minimal body content in a basic HTML document shell. */
const wrap = (body: string, head = '') => `<html><head>${head}</head><body>${body}</body></html>`;

/** Find changes matching a predicate. */
const findChanges = (diff: EmailDiff, pred: (c: EmailDiffChange) => boolean) =>
	diff.changes.filter(pred);

// ---------------------------------------------------------------------------
// Fixture blocks (reused across integration tests)
// ---------------------------------------------------------------------------

const textBlockV1: EditorBlock = {
	id: '1',
	type: 'text',
	content: {
		html: '<p>Hello World</p>',
		blockType: 'paragraph',
		fontSize: 16,
		textColor: '#333333',
	},
};

const imageBlock: EditorBlock = {
	id: '2',
	type: 'image',
	content: {
		src: 'https://example.com/hero.jpg',
		alt: 'Hero',
		width: 600,
		align: 'center',
	},
};

const buttonBlock: EditorBlock = {
	id: '3',
	type: 'button',
	content: {
		text: 'Click Me',
		url: 'https://example.com/cta',
		backgroundColor: '#007bff',
		textColor: '#ffffff',
		align: 'center',
		borderRadius: 4,
		paddingX: 24,
		paddingY: 12,
	},
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('diffEmails', () => {
	// ----- Empty / identical inputs ----------------------------------------

	describe('identical inputs', () => {
		it('returns identical=true for the same string', () => {
			const html = wrap('<p>Hello</p>');
			const result = diffEmails(html, html);

			expect(result.identical).toBe(true);
			expect(result.changes).toHaveLength(0);
			expect(result.sizeDelta).toBe(0);
			expect(result.stats).toEqual({
				addedElements: 0,
				removedElements: 0,
				modifiedStyles: 0,
				textChanges: 0,
				linkChanges: 0,
				imageChanges: 0,
			});
		});
	});

	// ----- Text changes ----------------------------------------------------

	describe('text changes', () => {
		it('truncates long text descriptions at 80 characters', () => {
			const longText = 'A'.repeat(120);
			const a = wrap('<p>Short</p>');
			const b = wrap(`<p>${longText}</p>`);
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'text');
			expect(added.length).toBeGreaterThanOrEqual(1);
			// The description should contain the truncated text followed by "..."
			const desc = added[0]!.description;
			expect(desc).toContain('...');
		});

		it('does not truncate text at exactly 80 characters', () => {
			const exactText = 'B'.repeat(80);
			const a = wrap('<p>Short</p>');
			const b = wrap(`<p>${exactText}</p>`);
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'text');
			expect(added.length).toBeGreaterThanOrEqual(1);
			// 80-char text should NOT have ellipsis (length > 80 triggers it)
			const desc = added[0]!.description;
			expect(desc).not.toContain('...');
		});

		it('extracts text from various HTML elements (h1-h6, td, th, div, span)', () => {
			const a = wrap('');
			const b = wrap(
				'<h1>Heading</h1><h2>Sub</h2><td>Cell</td><th>Header</th><div>Block</div><span>Inline</span>'
			);
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'text');
			const descriptions = added.map((c) => c.description).join(' ');
			expect(descriptions).toContain('Heading');
			expect(descriptions).toContain('Cell');
			expect(descriptions).toContain('Block');
			expect(descriptions).toContain('Inline');
		});

		it('strips nested HTML tags when extracting text', () => {
			const a = wrap('');
			const b = wrap('<p>Hello <strong>bold</strong> world</p>');
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'text');
			expect(added.length).toBeGreaterThanOrEqual(1);
			// The extracted text should not contain HTML tags
			expect(added[0]!.description).not.toContain('<strong>');
		});
	});

	// ----- Image changes ---------------------------------------------------

	describe('image changes', () => {
		it('detects added images', () => {
			const a = wrap('<p>Hello</p>');
			const b = wrap('<p>Hello</p><img src="https://example.com/new.png" />');
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'image');
			expect(added).toHaveLength(1);
			expect(added[0]!.description).toContain('https://example.com/new.png');
			expect(result.stats.imageChanges).toBe(1);
		});

		it('detects removed images', () => {
			const a = wrap('<img src="https://example.com/old.png" /><p>Text</p>');
			const b = wrap('<p>Text</p>');
			const result = diffEmails(a, b);

			const removed = findChanges(result, (c) => c.type === 'removed' && c.category === 'image');
			expect(removed).toHaveLength(1);
			expect(removed[0]!.description).toContain('https://example.com/old.png');
		});

		it('detects multiple image additions', () => {
			const a = wrap('');
			const b = wrap(
				'<img src="https://example.com/a.png" /><img src="https://example.com/b.png" />'
			);
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'image');
			expect(added).toHaveLength(2);
		});
	});

	// ----- Link changes ----------------------------------------------------

	describe('link changes', () => {
		it('detects added links', () => {
			const a = wrap('<p>Hello</p>');
			const b = wrap('<p>Hello</p><a href="https://example.com">Click</a>');
			const result = diffEmails(a, b);

			const added = findChanges(result, (c) => c.type === 'added' && c.category === 'link');
			expect(added).toHaveLength(1);
			expect(added[0]!.description).toContain('https://example.com');
			expect(result.stats.linkChanges).toBe(1);
		});

		it('detects removed links', () => {
			const a = wrap('<a href="https://old.com">Old</a>');
			const b = wrap('<p>No links</p>');
			const result = diffEmails(a, b);

			const removed = findChanges(result, (c) => c.type === 'removed' && c.category === 'link');
			expect(removed).toHaveLength(1);
		});
	});

	// ----- Style changes ---------------------------------------------------

	describe('style changes', () => {
		it('detects style attribute count increase', () => {
			const a = wrap('<p style="color:red">Text</p>');
			const b = wrap('<p style="color:red">Text</p><div style="margin:0">More</div>');
			const result = diffEmails(a, b);

			const styleChanges = findChanges(result, (c) => c.category === 'style');
			expect(styleChanges.length).toBeGreaterThanOrEqual(1);
			expect(styleChanges[0]!.type).toBe('modified');
			expect(result.stats.modifiedStyles).toBeGreaterThanOrEqual(1);
		});

		it('detects style attribute count decrease', () => {
			const a = wrap('<p style="color:red">A</p><p style="color:blue">B</p>');
			const b = wrap('<p style="color:red">A</p><p>B</p>');
			const result = diffEmails(a, b);

			const styleChanges = findChanges(result, (c) => c.category === 'style');
			expect(styleChanges.length).toBeGreaterThanOrEqual(1);
			expect(styleChanges[0]!.description).toContain('2');
			expect(styleChanges[0]!.description).toContain('1');
		});

		it('does not report style change when count is the same', () => {
			const a = wrap('<p style="color:red">Text</p>');
			const b = wrap('<p style="color:blue">Text</p>');
			const result = diffEmails(a, b);

			// Style count is still 1 in both, so no style category change reported
			const styleChanges = findChanges(result, (c) => c.category === 'style');
			expect(styleChanges).toHaveLength(0);
		});
	});

	// ----- Meta changes (title) --------------------------------------------

	describe('meta changes', () => {
		it('detects title changes', () => {
			const a = '<html><head><title>Newsletter V1</title></head><body></body></html>';
			const b = '<html><head><title>Newsletter V2</title></head><body></body></html>';
			const result = diffEmails(a, b);

			const metaChanges = findChanges(result, (c) => c.category === 'meta');
			expect(metaChanges).toHaveLength(1);
			expect(metaChanges[0]!.description).toContain('Newsletter V1');
			expect(metaChanges[0]!.description).toContain('Newsletter V2');
			expect(metaChanges[0]!.type).toBe('modified');
		});

		it('detects title added (empty to non-empty)', () => {
			const a = wrap('<p>Text</p>');
			const b = '<html><head><title>New Title</title></head><body><p>Text</p></body></html>';
			const result = diffEmails(a, b);

			const metaChanges = findChanges(result, (c) => c.category === 'meta');
			expect(metaChanges).toHaveLength(1);
			expect(metaChanges[0]!.description).toContain('New Title');
		});

		it('detects title removed (non-empty to empty)', () => {
			const a = '<html><head><title>Old Title</title></head><body><p>Text</p></body></html>';
			const b = wrap('<p>Text</p>');
			const result = diffEmails(a, b);

			const metaChanges = findChanges(result, (c) => c.category === 'meta');
			expect(metaChanges).toHaveLength(1);
		});
	});

	// ----- Size delta & structure ------------------------------------------

	describe('size delta', () => {
		it('reports positive sizeDelta when B is larger', () => {
			const a = wrap('<p>A</p>');
			const b = wrap('<p>A much longer paragraph with lots more text content here</p>');
			const result = diffEmails(a, b);

			expect(result.sizeDelta).toBeGreaterThan(0);
		});

		it('reports negative sizeDelta when B is smaller', () => {
			const a = wrap('<p>A much longer paragraph with lots more text content here</p>');
			const b = wrap('<p>A</p>');
			const result = diffEmails(a, b);

			expect(result.sizeDelta).toBeLessThan(0);
		});

		it('reports structure change when size differs by more than 100 bytes', () => {
			const a = wrap('<p>Short</p>');
			const padding = 'X'.repeat(200);
			const b = wrap(`<p>Short</p><div>${padding}</div>`);
			const result = diffEmails(a, b);

			const structureChanges = findChanges(result, (c) => c.category === 'structure');
			expect(structureChanges.length).toBeGreaterThanOrEqual(1);
			expect(structureChanges[0]!.description).toContain('bytes');
		});

		it('does not report structure change when size differs by 100 bytes or less', () => {
			const a = wrap('<p>Hello</p>');
			// Add a small amount of content (well under 100 bytes difference)
			const b = wrap('<p>Hello World</p>');
			const result = diffEmails(a, b);

			const structureChanges = findChanges(result, (c) => c.category === 'structure');
			expect(structureChanges).toHaveLength(0);
		});
	});

	// ----- Stats computation -----------------------------------------------

	describe('stats', () => {
		it('counts added and removed elements correctly', () => {
			const a = wrap('<p>Old text</p><img src="https://example.com/old.png" />');
			const b = wrap(
				'<p>New text</p><img src="https://example.com/new.png" /><a href="https://example.com">Link</a>'
			);
			const result = diffEmails(a, b);

			// Should have added elements (new text, new image, new link)
			expect(result.stats.addedElements).toBeGreaterThanOrEqual(1);
			// Should have removed elements (old text, old image)
			expect(result.stats.removedElements).toBeGreaterThanOrEqual(1);
		});

		it('textChanges counts both added and removed text', () => {
			const a = wrap('<p>Alpha</p><p>Beta</p>');
			const b = wrap('<p>Alpha</p><p>Gamma</p>');
			const result = diffEmails(a, b);

			// Beta removed, Gamma added => 2 text changes
			expect(result.stats.textChanges).toBe(2);
		});

		it('linkChanges counts both added and removed links', () => {
			const a = wrap('<a href="https://a.com">A</a>');
			const b = wrap('<a href="https://b.com">B</a>');
			const result = diffEmails(a, b);

			expect(result.stats.linkChanges).toBe(2);
		});

		it('imageChanges counts both added and removed images', () => {
			const a = wrap('<img src="https://example.com/a.png" />');
			const b = wrap('<img src="https://example.com/b.png" />');
			const result = diffEmails(a, b);

			expect(result.stats.imageChanges).toBe(2);
		});
	});

	// ----- Completely different inputs -------------------------------------

	// ----- Multiple changes combined ---------------------------------------

	// ----- Duplicate elements (set-based comparison) -----------------------

	describe('set-based comparison behavior', () => {
		it('does not double-count duplicate text blocks', () => {
			// Both A and B have the same text "Hello" repeated twice
			// Since extractElements uses a regex, it will find both occurrences,
			// but the set comparison means duplicates within the same set are collapsed
			const a = wrap('<p>Hello</p><p>Unique A</p>');
			const b = wrap('<p>Hello</p><p>Unique B</p>');
			const result = diffEmails(a, b);

			// "Hello" is in both sets, so no change for it
			// "Unique A" removed, "Unique B" added
			const addedText = findChanges(result, (c) => c.type === 'added' && c.category === 'text');
			const removedText = findChanges(result, (c) => c.type === 'removed' && c.category === 'text');
			expect(addedText.some((c) => c.description.includes('Unique B'))).toBe(true);
			expect(removedText.some((c) => c.description.includes('Unique A'))).toBe(true);
			// "Hello" should not appear in changes
			expect(addedText.some((c) => c.description.includes('Hello'))).toBe(false);
			expect(removedText.some((c) => c.description.includes('Hello'))).toBe(false);
		});

		it('handles duplicate images in the same document', () => {
			// Same image used twice in A, once in B - set-based means no image change
			const a = wrap(
				'<img src="https://example.com/logo.png" /><img src="https://example.com/logo.png" />'
			);
			const b = wrap('<img src="https://example.com/logo.png" />');
			const result = diffEmails(a, b);

			// Set-based: both have "logo.png" in their set, so no image change
			expect(result.stats.imageChanges).toBe(0);
		});
	});

	// ----- Integration with renderer (real rendered emails) ----------------

	describe('markup nobody closes', () => {
		it.each(['<p ', '<p>', '<img src="', '<img src="x" ', '<a href="', '<a href="x" '])(
			'takes time in proportion to the number of %s',
			(unit) => {
				expect(diffEmails(unit.repeat(40_000), '<p>a</p>').stats.textChanges).toBe(1);
			}
		);

		it('reads the last address of a tag, up to its quote', () => {
			const { changes } = diffEmails(
				'',
				'<img src="a" data-src="b"><img src="c><a href=d>e</a><a href="f" >g</a>'
			);
			expect(changes.map((c) => c.description).slice(0, 5)).toEqual([
				'Added text: "e"',
				'Added text: "g"',
				'Added image: b',
				'Added image: c><a href=d>e</a><a href=',
				'Added link: f',
			]);
		});
	});

	describe('integration with renderEmailHtml', () => {
		it('detects block reordering with different structural output', () => {
			const htmlA = renderEmailHtml([textBlockV1, imageBlock, buttonBlock]);
			const htmlB = renderEmailHtml([buttonBlock, imageBlock, textBlockV1]);
			const result = diffEmails(htmlA, htmlB);

			// Text, images, and links are extracted into sets, so the same elements
			// in different order should produce no text/image/link changes.
			// However, style count or size may differ due to render ordering.
			// The key insight: set-based comparison means reordering is NOT detected
			// for text/image/link categories.
			expect(result.stats.textChanges).toBe(0);
			expect(result.stats.imageChanges).toBe(0);
			expect(result.stats.linkChanges).toBe(0);
		});
	});

	// ----- Return type structure -------------------------------------------
});
