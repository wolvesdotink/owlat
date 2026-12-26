import { describe, it, expect } from 'vitest';
import {
	buildLanguageAdd,
	buildTranslationUpdate,
	readOverlayField,
	translationBaseOf,
	type TranslationBase,
} from '../translationSave';
import type { SharedRenderOptions } from '../useEmailHtmlRendering';
import { EMAIL_RENDERER_VERSION } from '@owlat/email-renderer/version';
import { itemTextKey } from '@owlat/api/translationMerge';

/**
 * The translation table's write: the overlay text and the HTML
 * the send path delivers are built from one frozen row and travel together,
 * named by that row's revision. Rendered with the real email renderer, so the
 * assertions read what a recipient would get.
 */

const renderOptions: SharedRenderOptions = {
	isLightOnly: undefined,
	variableType: 'personalization',
	organization: { theme: undefined, assetBaseUrl: undefined },
};

const CONTENT = JSON.stringify([
	{ id: 'b1', type: 'text', content: { html: 'Hello world' } },
	{ id: 'b2', type: 'button', content: { text: 'Click me', url: 'https://example.com' } },
]);

const base = (overrides: Partial<TranslationBase> = {}): TranslationBase => ({
	content: CONTENT,
	subject: 'English subject',
	previewText: undefined,
	translations: {
		de: {
			subject: 'Deutscher Betreff',
			previewText: 'Vorschau',
			blocks: { b1: { html: 'Hallo Welt' }, b2: { buttonText: 'Klick mich' } },
		},
	},
	revision: 7,
	...overrides,
});

describe('buildTranslationUpdate', () => {
	it('refuses to build a write on overlays it could not read', () => {
		const unreadable = translationBaseOf({ content: CONTENT, subject: 'S', translations: '{de' });
		expect(() =>
			buildTranslationUpdate(
				unreadable,
				'de',
				[{ field: { kind: 'subject' }, value: 'Betreff' }],
				renderOptions
			)
		).toThrow();
	});

	it('starts an overlay that has no subject or blocks yet from empty ones', () => {
		const payload = buildTranslationUpdate(
			base({ translations: { fr: { previewText: 'Aperçu' } } }),
			'fr',
			[{ field: { kind: 'block', blockId: 'b1', property: 'html' }, value: 'Bonjour' }],
			renderOptions
		);
		expect(payload.subject).toBe('');
		expect(payload.previewText).toBe('Aperçu');
		expect(JSON.parse(payload.blocks)).toEqual({ b1: { html: 'Bonjour' } });
	});

	it('leaves the base overlay untouched', () => {
		const frozen = base();
		buildTranslationUpdate(
			frozen,
			'de',
			[{ field: { kind: 'block', blockId: 'b1', property: 'html' }, value: 'Guten Tag' }],
			renderOptions
		);
		expect(frozen.translations['de']?.blocks?.['b1']).toEqual({ html: 'Hallo Welt' });
	});

	it('renders the HTML from the edited overlay and names the base revision', () => {
		const payload = buildTranslationUpdate(
			base(),
			'de',
			[{ field: { kind: 'block', blockId: 'b1', property: 'html' }, value: 'Guten Tag' }],
			renderOptions
		);

		expect(payload.expectedContentRevision).toBe(7);
		expect(payload.rendererVersion).toBe(EMAIL_RENDERER_VERSION);
		expect(payload.language).toBe('de');
		expect(payload.subject).toBe('Deutscher Betreff');
		expect(payload.previewText).toBe('Vorschau');
		expect(JSON.parse(payload.blocks)).toEqual({
			b1: { html: 'Guten Tag' },
			b2: { buttonText: 'Klick mich' },
		});
		// The delivery HTML carries the new text and the untouched cells, on the
		// default content's structure; nothing of the old value or the English text.
		expect(payload.htmlContent).toContain('Guten Tag');
		expect(payload.htmlContent).toContain('Klick mich');
		expect(payload.htmlContent).toContain('https://example.com');
		expect(payload.htmlContent).not.toContain('Hallo Welt');
		expect(payload.htmlContent).not.toContain('Hello world');
	});

	it('applies several edits of one language in one payload', () => {
		const payload = buildTranslationUpdate(
			base(),
			'de',
			[
				{ field: { kind: 'subject' }, value: 'Neuer Betreff' },
				{ field: { kind: 'block', blockId: 'b2', property: 'buttonText' }, value: 'Los' },
			],
			renderOptions
		);

		expect(payload.subject).toBe('Neuer Betreff');
		expect(payload.htmlContent).toContain('Los');
		expect(payload.htmlContent).toContain('Hallo Welt');
	});

	it('leaves the base untouched, so a later write is built on the server row', () => {
		const frozen = base();
		const before = JSON.stringify(frozen);

		buildTranslationUpdate(
			frozen,
			'de',
			[{ field: { kind: 'block', blockId: 'b1', property: 'html' }, value: 'Neu' }],
			renderOptions
		);

		expect(JSON.stringify(frozen)).toBe(before);
	});

	it('omits previewText for an overlay without one (transactional emails)', () => {
		const payload = buildTranslationUpdate(
			base({ translations: { de: { subject: 'Betreff', blocks: {} } } }),
			'de',
			[{ field: { kind: 'subject' }, value: 'Neu' }],
			renderOptions
		);

		expect(payload).not.toHaveProperty('previewText');
		// A cell without an overlay value renders the default text.
		expect(payload.htmlContent).toContain('Hello world');
	});
});

describe('buildLanguageAdd', () => {
	it('renders the default content as the seeded language HTML, at the base revision', () => {
		const write = buildLanguageAdd(
			base({ revision: 3, previewText: 'Default preview' }),
			'ar',
			renderOptions
		);

		expect(write.expectedContentRevision).toBe(3);
		expect(write.rendererVersion).toBe(EMAIL_RENDERER_VERSION);
		expect(write.htmlContent).toContain('Hello world');
		expect(write.htmlContent).toContain('Click me');
		// Declared as the language it is added for, with the default's preview line.
		expect(write.htmlContent).toContain(' lang="ar" dir="rtl"');
		expect(write.htmlContent).toContain('Default preview');
	});
});

describe('translationBaseOf', () => {
	it.each([
		['a list', '[]'],
		['an overlay with a non-string subject', JSON.stringify({ de: { subject: 1, blocks: {} } })],
		['Block text that is an object', JSON.stringify({ de: { blocks: { b1: { html: {} } } } })],
	])('reads overlays that are %s as unreadable', (_case, translations) => {
		expect(translationBaseOf({ content: CONTENT, subject: 'S', translations })).toMatchObject({
			translations: {},
			translationsUnreadable: true,
		});
	});

	it('reads a row without translations as no overlays, readable', () => {
		const frozen = translationBaseOf({ content: CONTENT, subject: 'S' });
		expect(frozen.translations).toEqual({});
		expect(frozen.translationsUnreadable).toBeUndefined();
	});

	it('freezes the row, reading a missing revision as 0 and bad JSON as unreadable overlays', () => {
		expect(
			translationBaseOf({ content: CONTENT, subject: 'S', translations: '{not json' })
		).toEqual({
			content: CONTENT,
			subject: 'S',
			translations: {},
			translationsUnreadable: true,
			revision: 0,
		});
		expect(
			translationBaseOf({
				content: CONTENT,
				subject: 'S',
				translations: JSON.stringify({ fr: { subject: 'F', blocks: {} } }),
				contentRevision: 12,
			}).revision
		).toBe(12);
	});
});

describe('item text cells', () => {
	const listContent = JSON.stringify([
		{
			id: 'l1',
			type: 'list',
			content: { items: ['Free shipping', 'Returns'], listType: 'bullet' },
		},
	]);

	it('writes a list item into the overlay entry the merge reads, keeping the others', () => {
		const listBase = base({
			content: listContent,
			translations: {
				de: {
					subject: 'Betreff',
					blocks: { l1: { texts: { [itemTextKey('Returns')]: 'Rückgabe' } } },
				},
			},
		});
		const field = {
			kind: 'blockEntry' as const,
			blockId: 'l1',
			map: 'texts' as const,
			key: itemTextKey('Free shipping'),
		};
		const payload = buildTranslationUpdate(
			listBase,
			'de',
			[{ field, value: 'Kostenloser Versand' }],
			renderOptions
		);
		expect(JSON.parse(payload.blocks)).toEqual({
			l1: {
				texts: {
					[itemTextKey('Returns')]: 'Rückgabe',
					[itemTextKey('Free shipping')]: 'Kostenloser Versand',
				},
			},
		});
		expect(payload.htmlContent).toContain('Kostenloser Versand');
		expect(payload.htmlContent).toContain('Rückgabe');
		expect(readOverlayField(listBase.translations['de'], field)).toBe('');
		expect(listBase.translations['de']!.blocks!['l1']!.texts).toEqual({
			[itemTextKey('Returns')]: 'Rückgabe',
		});
	});
});
