/**
 * The stored HTML of templates and transactional emails is rendered on the
 * server from the stored (sanitized) blocks. HTML a client sends with a save or
 * a publish is not stored.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { api } from '../_generated/api';
import { createTestEmailTemplate, createTestTransactionalEmail } from './factories';
import { renderPublishableEmail } from '../lib/publishableEmailRender';
import { itemTextKey } from '../emailTemplates/translationMerge';
import { composeCampaign } from '../delivery/sendComposition/campaign';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		requireOrgPermission: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
	};
});

const modules = import.meta.glob('../**/*.*s');

const CLIENT_HTML =
	'<html><body><p>client copy</p><img src="x" onerror="window.__x=1"></body></html>';
const UNSAFE_TEXT = '<p>Hello there</p><img src="x" onerror="window.__x=1">';

const blocksJson = (html: string) =>
	JSON.stringify([{ id: 'b1', type: 'text', content: { html, blockType: 'paragraph' } }]);

const seedTemplate = (t: TestConvex<typeof schema>, overrides: Record<string, unknown> = {}) =>
	t.run(async (ctx) =>
		ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({ content: blocksJson('<p>Stored body</p>'), ...overrides })
		)
	);

/** Whether stored HTML carries dark-mode styles. */
const hasDarkStyles = (html: string | undefined) => html!.includes('prefers-color-scheme');

describe('light-only emails', () => {
	const kit = (t: TestConvex<typeof schema>, isLightOnly: boolean) =>
		t.run((ctx) =>
			ctx.db.insert('instanceSettings', { brandKit: { isLightOnly }, createdAt: 1, updatedAt: 1 })
		);

	it('follow the brand kit until the email chooses, and again once it stops', async () => {
		const t = convexTest(schema, modules);
		await kit(t, true);
		const templateId = await seedTemplate(t);
		const saved = async (args: { subject?: string; isLightOnly?: boolean | null }) => {
			await t.mutation(api.emailTemplates.emails.update, { templateId, ...args });
			return (await t.run((ctx) => ctx.db.get(templateId)))!;
		};
		expect(hasDarkStyles((await saved({ subject: 'Hello' })).htmlContent)).toBe(false);
		expect(hasDarkStyles((await saved({ isLightOnly: false })).htmlContent)).toBe(true);
		// Another edit keeps the choice.
		expect(hasDarkStyles((await saved({ subject: 'Hi' })).htmlContent)).toBe(true);
		const followed = await saved({ isLightOnly: null });
		expect('isLightOnly' in followed).toBe(false);
		expect(hasDarkStyles(followed.htmlContent)).toBe(false);
	});

	it('keep the choice through a translation write and a publish', async () => {
		const t = convexTest(schema, modules);
		const id = await t.run((ctx) =>
			ctx.db.insert(
				'transactionalEmails',
				createTestTransactionalEmail({
					status: 'draft',
					content: blocksJson('<p>Stored body</p>'),
					isLightOnly: true,
					defaultLanguage: 'en',
					supportedLanguages: ['en'],
				})
			)
		);
		await t.mutation(api.transactional.emails.update, {
			id,
			supportedLanguages: ['en', 'de'],
			translations: JSON.stringify({ de: { subject: 'Hallo', blocks: {} } }),
		});
		await t.mutation(api.transactional.emails.publish, { id });
		const row = (await t.run((ctx) => ctx.db.get(id)))!;
		expect(row.status).toBe('published');
		expect(hasDarkStyles(row.htmlContent)).toBe(false);
		expect(row.htmlTranslations).toContain('light only');
		expect(hasDarkStyles(row.htmlTranslations)).toBe(false);
	});
});

describe('email template saves', () => {
	it('stores the server render of the sanitized blocks, not the client HTML', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t);

		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			content: blocksJson(UNSAFE_TEXT),
			htmlContent: CLIENT_HTML,
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.htmlContent).not.toContain('client copy');
		expect(row!.htmlContent).not.toContain('onerror');
		expect(row!.htmlContent).toContain('Hello there');
		expect(row!.htmlContent).toBe(renderPublishableEmail(row!, 'personalization', undefined).html);
	});

	it('replaces an HTML-only save with the render of the stored blocks', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t);

		await t.mutation(api.emailTemplates.emails.update, { templateId, htmlContent: CLIENT_HTML });

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.htmlContent).not.toContain('client copy');
		expect(row!.htmlContent).toContain('Stored body');
	});

	it('renders translated HTML from the overlays, not from the client', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			defaultLanguage: 'en',
			supportedLanguages: ['en', 'de'],
		});

		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			translations: JSON.stringify({
				de: { subject: 'Hallo', blocks: { b1: { html: '<p>Gespeicherter Text</p>' } } },
			}),
			htmlTranslations: JSON.stringify({
				de: { htmlContent: CLIENT_HTML, subject: 'Hallo' },
			}),
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		const de = JSON.parse(row!.htmlTranslations!).de;
		expect(de.htmlContent).toContain('Gespeicherter Text');
		expect(de.htmlContent).not.toContain('client copy');
	});

	it('renders translated list items, table text, menu labels and accordion titles', async () => {
		const t = convexTest(schema, modules);
		const k = itemTextKey;
		const templateId = await seedTemplate(t, {
			defaultLanguage: 'en',
			supportedLanguages: ['en', 'de'],
			translations: JSON.stringify({ de: { subject: 'Hallo', blocks: {} } }),
			content: JSON.stringify([
				{ id: 'list', type: 'list', content: { items: ['Free shipping'], listType: 'bullet' } },
				{
					id: 'table',
					type: 'table',
					content: { headers: ['Product'], rows: [['Shirt']], footerRow: ['Total'] },
				},
				{
					id: 'menu',
					type: 'menu',
					content: { items: [{ label: 'Shop', url: 'https://owlat.com/shop' }], align: 'center' },
				},
				{
					id: 'acc',
					type: 'accordion',
					content: { sections: [{ id: 's1', title: 'Shipping', items: [] }] },
				},
			]),
		});

		await t.mutation(api.emailTemplates.i18n.updateTranslation, {
			templateId,
			language: 'de',
			blocks: JSON.stringify({
				list: { texts: { [k('Free shipping')]: '<img src=x onerror=alert(1)>Versand' } },
				table: {
					texts: { [k('Product')]: 'Produkt', [k('Shirt')]: 'Hemd', [k('Total')]: 'Summe' },
				},
				menu: { texts: { [k('Shop')]: 'Laden' } },
				acc: { sectionTitles: { s1: 'Lieferung' } },
			}),
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		const de = JSON.parse(row!.htmlTranslations!).de.htmlContent as string;
		// Translated text is escaped as the source text is, never markup.
		expect(de).toContain('&lt;img src=x onerror=alert(1)&gt;Versand');
		expect(de).not.toContain('<img src=x');
		for (const text of ['Produkt', 'Hemd', 'Summe', 'Laden', 'Lieferung']) {
			expect(de).toContain(text);
		}
		expect(de).toContain('https://owlat.com/shop');
		expect(de).not.toContain('Free shipping');
		expect(row!.htmlContent).toContain('Free shipping');
		expect(row!.htmlContent).not.toContain('Versand');
	});

	it('renders a never-rendered row on publish instead of taking the client HTML', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, { htmlContent: undefined });

		await t.mutation(api.emailTemplates.emails.publish, { templateId, htmlContent: CLIENT_HTML });

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.status).toBe('published');
		expect(row!.htmlContent).not.toContain('client copy');
		expect(row!.htmlContent).toContain('Stored body');
	});
});

describe('text/plain body and subject on save', () => {
	it('stores the generated text/plain body, not the client one', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t);

		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			content: blocksJson('<p>Fresh body</p>'),
			plainTextContent: 'client text',
			plainTextOverride: '',
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.plainTextContent).not.toContain('client text');
		expect(row!.plainTextContent).toContain('Fresh body');
		expect(row!.plainTextContent).toBe(
			renderPublishableEmail(row!, 'personalization', undefined).plainTextContent
		);
	});

	it('keeps the author override as the text/plain body', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t);

		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			content: blocksJson('<p>Fresh body</p>'),
			plainTextContent: 'My own words',
			plainTextOverride: 'My own words',
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.plainTextOverride).toBe('My own words');
		expect(row!.plainTextContent).toBe('My own words');
	});

	it('regenerates the text/plain body when the override is cleared', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			plainTextOverride: 'My own words',
			plainTextContent: 'My own words',
		});

		await t.mutation(api.emailTemplates.emails.update, { templateId, plainTextOverride: '' });

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.plainTextOverride).toBeUndefined();
		expect(row!.plainTextContent).toContain('Stored body');
	});

	it('re-renders translated HTML when only the default subject changes', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			subject: 'Old subject',
			defaultLanguage: 'en',
			supportedLanguages: ['en', 'de'],
			translations: JSON.stringify({ de: { blocks: { b1: { html: '<p>Text</p>' } } } }),
		});

		await t.mutation(api.emailTemplates.emails.update, { templateId, subject: 'New subject' });

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(JSON.parse(row!.htmlTranslations!).de.subject).toBe('New subject');
	});
});

describe('rows saved before server rendering', () => {
	it('publishes a render of the blocks, not the HTML the row still holds', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, { htmlContent: CLIENT_HTML });

		await t.mutation(api.emailTemplates.emails.publish, { templateId });

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.status).toBe('published');
		expect(row!.htmlContent).not.toContain('client copy');
		expect(row!.htmlContent).toContain('Stored body');
	});

	it('renders a duplicate from the blocks instead of copying the stored HTML', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			htmlContent: CLIENT_HTML,
			htmlRenderState: { stale: true, failureCount: 0 },
		});

		const copyId = await t.mutation(api.emailTemplates.emails.duplicate, { templateId });

		const copy = await t.run((ctx) => ctx.db.get(copyId));
		expect(copy!.htmlContent).not.toContain('client copy');
		expect(copy!.htmlContent).toContain('Stored body');
		expect(copy!.htmlRenderState).toBeUndefined();
	});

	it('does the same for a transactional email', async () => {
		const t = convexTest(schema, modules);
		const id = await t.run((ctx) =>
			ctx.db.insert(
				'transactionalEmails',
				createTestTransactionalEmail({
					content: blocksJson('<p>Stored body</p>'),
					htmlContent: CLIENT_HTML,
				})
			)
		);

		await t.mutation(api.transactional.emails.publish, { id });
		const row = await t.run((ctx) => ctx.db.get(id));
		expect(row!.htmlContent).not.toContain('client copy');
		expect(row!.htmlContent).toContain('Stored body');
	});
});

describe('transactional email saves', () => {
	it('stores the server render of the sanitized blocks, not the client HTML', async () => {
		const t = convexTest(schema, modules);
		const id = await t.mutation(api.transactional.emails.create, {
			name: 'Receipt',
			slug: 'receipt',
			content: blocksJson('<p>Stored body</p>'),
		});

		await t.mutation(api.transactional.emails.update, {
			id,
			content: blocksJson(UNSAFE_TEXT),
			htmlContent: CLIENT_HTML,
		});

		const row = await t.run((ctx) => ctx.db.get(id));
		expect(row!.htmlContent).not.toContain('client copy');
		expect(row!.htmlContent).not.toContain('onerror');
		expect(row!.htmlContent).toBe(renderPublishableEmail(row!, 'data', undefined).html);
	});
});

describe('document language', () => {
	it('declares the default language on the default render and each language on its own', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			defaultLanguage: 'de',
			supportedLanguages: ['de', 'fr'],
		});

		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			translations: JSON.stringify({
				fr: { subject: 'Bonjour', blocks: { b1: { html: '<p>Texte</p>' } } },
			}),
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		expect(row!.htmlContent).toContain(' lang="de"');
		const fr = JSON.parse(row!.htmlTranslations!).fr;
		expect(fr.htmlContent).toContain(' lang="fr"');
	});

	it('declares the default language of a transactional email', async () => {
		const t = convexTest(schema, modules);
		const id = await t.run((ctx) =>
			ctx.db.insert(
				'transactionalEmails',
				createTestTransactionalEmail({
					content: blocksJson('<p>Stored body</p>'),
					defaultLanguage: 'de',
					supportedLanguages: ['de'],
				})
			)
		);

		await t.mutation(api.transactional.emails.update, {
			id,
			content: blocksJson('<p>Hallo</p>'),
		});

		const row = await t.run((ctx) => ctx.db.get(id));
		expect(row!.htmlContent).toContain(' lang="de"');
	});
});

describe('document direction', () => {
	const AR = { subject: 'مرحبا', blocks: { b1: { html: '<p>نص محفوظ</p>' } } };
	const withArabic = {
		defaultLanguage: 'en',
		supportedLanguages: ['en', 'ar'],
		translations: JSON.stringify({ ar: AR }),
	};
	const rootTag = (html: string | undefined) => /<html[^>]*>/.exec(html ?? '')?.[0];

	type StoredHtml = { htmlContent?: string; htmlTranslations?: string } | null;
	/** Arabic is stored right-to-left, the English default of the same row is not. */
	const expectOnlyArabicRtl = (row: StoredHtml) => {
		const ar = JSON.parse(row!.htmlTranslations!).ar.htmlContent as string;
		expect(ar).toContain('نص محفوظ');
		expect(rootTag(ar)).toContain(' lang="ar" dir="rtl"');
		expect(rootTag(row!.htmlContent)).toContain(' lang="en"');
		expect(row!.htmlContent).not.toContain('dir="rtl"');
	};

	it('is right-to-left for the Arabic translation of a saved template', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, withArabic);
		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			content: blocksJson('<p>Edited</p>'),
		});
		expectOnlyArabicRtl(await t.run((ctx) => ctx.db.get(templateId)));
	});

	it('is right-to-left when a translation is written', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			...withArabic,
			translations: JSON.stringify({ ar: { subject: 'مرحبا', blocks: {} } }),
		});
		await t.mutation(api.emailTemplates.i18n.updateTranslation, {
			templateId,
			language: 'ar',
			blocks: JSON.stringify(AR.blocks),
		});
		expectOnlyArabicRtl(await t.run((ctx) => ctx.db.get(templateId)));
	});

	it('is right-to-left when a template is published or duplicated', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, withArabic);
		await t.mutation(api.emailTemplates.emails.publish, { templateId });
		expectOnlyArabicRtl(await t.run((ctx) => ctx.db.get(templateId)));

		const copyId = await t.mutation(api.emailTemplates.emails.duplicate, { templateId });
		expectOnlyArabicRtl(await t.run((ctx) => ctx.db.get(copyId)));
	});

	it('is right-to-left for a transactional email', async () => {
		const t = convexTest(schema, modules);
		const id = await t.run((ctx) =>
			ctx.db.insert(
				'transactionalEmails',
				createTestTransactionalEmail({ content: blocksJson('<p>Stored</p>'), ...withArabic })
			)
		);
		await t.mutation(api.transactional.emails.update, {
			id,
			content: blocksJson('<p>Edited</p>'),
		});
		expectOnlyArabicRtl(await t.run((ctx) => ctx.db.get(id)));
	});

	it('follows a right-to-left default language and reaches the sent campaign', async () => {
		const t = convexTest(schema, modules);
		const templateId = await seedTemplate(t, {
			defaultLanguage: 'he-IL',
			supportedLanguages: ['he-IL', 'en'],
			translations: JSON.stringify({ en: { subject: 'Hello', blocks: {} } }),
		});
		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			content: blocksJson('<p>שלום</p>'),
		});

		const row = await t.run((ctx) => ctx.db.get(templateId));
		const en = JSON.parse(row!.htmlTranslations!).en.htmlContent as string;
		expect(en).not.toContain('dir="rtl"');
		const sent = composeCampaign({
			kind: 'campaign',
			template: { subject: row!.subject, htmlContent: row!.htmlContent! },
			contactInfo: { email: 'reader@owlat.example' },
		});
		expect(rootTag(sent.html)).toContain(' lang="he-IL" dir="rtl"');
	});
});

describe('default social icons', () => {
	const socialBlocks = JSON.stringify([
		{
			id: 's1',
			type: 'social',
			content: {
				links: [{ platform: 'facebook', url: 'https://example.com', enabled: true }],
				iconStyle: 'filled',
				align: 'center',
				iconSize: 32,
				iconSpacing: 8,
				iconColor: '#000000',
			},
		},
	]);

	it('sends the icons from the instance site URL', async () => {
		vi.stubEnv('SITE_URL', 'https://app.owlat.example/');
		try {
			const t = convexTest(schema, modules);
			const templateId = await seedTemplate(t);

			await t.mutation(api.emailTemplates.emails.update, { templateId, content: socialBlocks });

			const row = await t.run((ctx) => ctx.db.get(templateId));
			const sent = composeCampaign({
				kind: 'campaign',
				template: { subject: row!.subject, htmlContent: row!.htmlContent! },
				contactInfo: { email: 'reader@owlat.example' },
			});
			expect(sent.html).toContain(
				'src="https://app.owlat.example/social-icons/badge/facebook.png"'
			);
			expect(sent.html).not.toContain('src="/social-icons/');
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
