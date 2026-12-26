/**
 * `/api/v1/templates` and the block edits of both email kinds, through the
 * real router, key gate and body cap. The content scan follows a marker in the
 * HTML; the rerender pool is stubbed because its component is not registered
 * in convex-test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EmailScannerModule from '@owlat/email-scanner';
import { createTestCampaign, enableFeatures } from '../../__tests__/factories';
import type { Id } from '../../_generated/dataModel';
import { renderPublishableEmail } from '../../lib/publishableEmailRender';
import { checkContent, MAX_STORED_EMAIL_BYTES } from '../templateContent';
import { refusal, request, seedKey, setupTest, success, text, type T } from './helpers.testlib';

vi.mock('@owlat/email-scanner', async (importOriginal) => {
	const original = await importOriginal<typeof EmailScannerModule>();
	return {
		...original,
		scanContent: vi.fn((_subject: string, html: string) =>
			html.includes('BLOCKED-MARKER')
				? {
						score: 80,
						pass: false,
						flags: [{ type: 'phishing_url', severity: 'high', description: 'bad link' }],
						level: 'blocked',
					}
				: { score: 0, pass: true, flags: [], level: 'clean' }
		),
	};
});

vi.mock('../../emailBlocks/renderingPool', async () => ({
	...(await vi.importActual('../../emailBlocks/renderingPool')),
	rerenderBlocksPool: { enqueueAction: vi.fn().mockResolvedValue(undefined) },
}));

const DRAFT_ONLY = ['templates:read', 'templates:write'];
const FULL = [...DRAFT_ONLY, 'templates:publish'];

const TEMPLATE = {
	name: 'Spring newsletter',
	subject: 'Spring is here, {{firstName}}',
	previewText: 'New arrivals',
	blocks: [text('intro', '<p>Hello {{firstName}}</p>'), text('outro', '<p>See you soon</p>')],
	translations: {
		de: {
			subject: 'Der Frühling ist da',
			previewText: 'Neu eingetroffen',
			blocks: { intro: { html: '<p>Hallo {{firstName}}</p>' } },
		},
	},
};

const SAVED_ENV = { ...process.env };
beforeEach(() => {
	process.env['SITE_URL'] = 'https://mail.example.com';
	process.env['OWLAT_DEV_MODE'] = 'true';
});
afterEach(() => {
	process.env = { ...SAVED_ENV };
});

async function createTemplate(t: T, key: string, body: unknown = TEMPLATE) {
	const res = await request(t, key, 'POST', '/api/v1/templates', body);
	return (await success('createTemplate', res)).template;
}

const insertCampaign = (t: T, templateId: string, status: 'scheduled' | 'sending') =>
	t.run((ctx) =>
		ctx.db.insert(
			'campaigns',
			createTestCampaign({
				status,
				emailTemplateId: templateId as Id<'emailTemplates'>,
			}) as never
		)
	);

const rowOf = (t: T, id: string) => t.run((ctx) => ctx.db.get(id as Id<'emailTemplates'>));

describe('marketing templates', () => {
	it('creates a rendered draft with its translations, and lists and reads it', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const template = await createTemplate(t, key);
		expect(template).toMatchObject({
			type: 'marketing',
			status: 'draft',
			languages: ['en', 'de'],
			translations: { de: { previewText: 'Neu eingetroffen' } },
		});
		expect((await rowOf(t, template.id))?.htmlContent).toContain('See you soon');

		const list = await success('listTemplates', await request(t, key, 'GET', '/api/v1/templates'));
		expect(list.map((entry: { id: string }) => entry.id)).toEqual([template.id]);
		const read = await request(t, key, 'GET', `/api/v1/templates/${template.id}`);
		expect(read.headers.get('ETag')).toBe(`"${template.revision}"`);
		expect(await success('getTemplate', read)).toEqual(template);
	});

	it('a read is an export: putting it back unchanged keeps the content', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const template = await createTemplate(t, key);
		const put = await request(t, key, 'PUT', `/api/v1/templates/${template.id}`, template);
		const { template: after } = await success('updateTemplate', put);
		expect(after.blocks).toEqual(template.blocks);
		expect(after.translations).toEqual(template.translations);
	});

	it('keeps a light-only choice a write leaves out, and clears it with null', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const template = await createTemplate(t, key, { ...TEMPLATE, isLightOnly: true });
		expect(template.isLightOnly).toBe(true);
		const stored = async () => (await rowOf(t, template.id))!;
		expect((await stored()).htmlContent).not.toContain('prefers-color-scheme');
		expect((await stored()).htmlTranslations).not.toContain('prefers-color-scheme');

		const put = async (body: unknown) =>
			(
				await success(
					'updateTemplate',
					await request(t, key, 'PUT', `/api/v1/templates/${template.id}`, body)
				)
			).template;
		expect((await put(TEMPLATE)).isLightOnly).toBe(true);
		expect((await put({ ...TEMPLATE, isLightOnly: null })).isLightOnly).toBeNull();
		expect((await stored()).htmlContent).toContain('prefers-color-scheme');
	});

	it('checks a write that leaves the light-only choice out with the stored one', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		// Every language stores its own HTML, so the dark styles of all of them
		// together decide whether the email fits.
		const languages = Array.from({ length: 100 }, (_, i) => `en-X${100 + i}`);
		const htmlBytes = (blocks: unknown[], isLightOnly: boolean) =>
			checkContent(
				blocks,
				{ variableType: 'data', language: 'en', previewText: undefined, isLightOnly },
				undefined
			).htmlBytes;
		const intro = (length: number) => [text('intro', `<p>${'a'.repeat(length)}</p>`)];
		const [light, dark] = [htmlBytes(intro(1), true), htmlBytes(intro(1), false)];
		const perLanguage = MAX_STORED_EMAIL_BYTES / (languages.length + 1);
		const body = {
			name: 'Receipt',
			blocks: intro(Math.floor(perLanguage - (light + dark) / 2)),
			translations: Object.fromEntries(languages.map((language) => [language, {}])),
		};

		const template = await createTemplate(t, key, { ...body, isLightOnly: true });
		const path = `/api/v1/templates/${template.id}`;
		expect((await request(t, key, 'PUT', path, body)).status).toBe(200);
		expect((await request(t, key, 'PUT', path, { ...body, isLightOnly: null })).status).toBe(400);

		const slugPath = '/api/v1/transactional-emails/receipt';
		const email = { ...body, dataVariablesSchema: {} };
		const created = await request(t, key, 'PUT', slugPath, { ...email, isLightOnly: true });
		expect(created.status).toBe(200);
		expect((await request(t, key, 'PUT', slugPath, email)).status).toBe(200);
	});

	it('refuses a write built on an older revision', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const template = await createTemplate(t, key);
		const path = `/api/v1/templates/${template.id}`;
		const guard = { 'If-Match': `"${template.revision}"` };
		await success('updateTemplate', await request(t, key, 'PUT', path, TEMPLATE, guard));
		await refusal(
			'updateTemplate',
			await request(t, key, 'PUT', path, TEMPLATE, guard),
			409,
			'revision_mismatch'
		);
	});

	it('publishes, unpublishes and deletes, naming the key in the audit log', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, FULL);
		const { id } = await createTemplate(t, key);
		const path = `/api/v1/templates/${id}`;
		const published = await request(t, key, 'POST', `${path}/publish`);
		expect((await success('publishTemplate', published)).status).toBe('published');
		const unpublished = await request(t, key, 'POST', `${path}/unpublish`);
		expect((await success('unpublishTemplate', unpublished)).status).toBe('draft');

		expect(await success('deleteTemplate', await request(t, key, 'DELETE', path))).toEqual({
			id,
			deleted: true,
		});
		expect((await rowOf(t, id))?.deletedAt).toBeDefined();
		expect((await request(t, key, 'GET', path)).status).toBe(404);
		const audit = await t.run(async (ctx) =>
			(await ctx.db.query('auditLogs').collect()).filter((row) => row.resourceId === id)
		);
		expect(audit.length).toBeGreaterThan(0);
		expect(new Set(audit.map((row) => row.userId))).toEqual(new Set(['api']));
	});

	it('scans a change to a template a campaign is sending, and keeps the old content', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, FULL);
		const { id } = await createTemplate(t, key);
		await insertCampaign(t, id, 'sending');
		const operations = [{ op: 'update', blockId: 'outro', content: { html: 'BLOCKED-MARKER' } }];
		const res = await request(t, key, 'POST', `/api/v1/templates/${id}/blocks`, { operations });
		await refusal('editTemplateBlocks', res, 422, 'content_blocked');
		expect((await rowOf(t, id))?.content).toContain('See you soon');
	});

	it.each(['scheduled', 'sending'] as const)(
		'refuses to delete the template a %s campaign uses',
		async (status) => {
			const t = setupTest();
			const { key } = await seedKey(t, FULL);
			const { id } = await createTemplate(t, key);
			await insertCampaign(t, id, status);
			const res = await request(t, key, 'DELETE', `/api/v1/templates/${id}`);
			await refusal('deleteTemplate', res, 422, 'template_in_use');
			expect((await rowOf(t, id))?.deletedAt).toBeUndefined();
		}
	);

	it('answers a preview link that expires', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const { id } = await createTemplate(t, key);
		const res = await request(t, key, 'POST', `/api/v1/templates/${id}/preview-link`);
		const link = await success('createTemplatePreviewLink', res);
		expect(link.url).toMatch(/^https:\/\/mail\.example\.com\//);
		expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now());
	});

	it.each([
		['GET', '/api/v1/templates/{id}'],
		['POST', '/api/v1/templates/{id}/unpublish'],
		['DELETE', '/api/v1/templates/{id}'],
		['GET', '/api/v1/campaigns/{id}'],
		['DELETE', '/api/v1/campaigns/{id}'],
		['GET', '/api/v1/saved-blocks/{id}'],
		['DELETE', '/api/v1/saved-blocks/{id}'],
		['DELETE', '/api/v1/media/{id}'],
	])('answers 404 when %s %s names an id of something else', async (method, path) => {
		const t = setupTest();
		await enableFeatures(t, ['campaigns']);
		const { key, keyId } = await seedKey(t, [
			...FULL,
			'campaigns:read',
			'campaigns:write',
			'media:write',
		]);
		const res = await request(t, key, method, path.replace('{id}', keyId));
		expect((await res.json()).error.category).toBe('not_found');
		expect(res.status).toBe(404);
	});

	it('answers 404 for an action a template does not have', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, FULL);
		const { id } = await createTemplate(t, key);
		expect((await request(t, key, 'POST', `/api/v1/templates/${id}/send`)).status).toBe(404);
	});
});

describe('a key without templates:publish only drafts', () => {
	it('can neither publish nor change a published template', async () => {
		const t = setupTest();
		const full = await seedKey(t, FULL);
		const draft = await seedKey(t, DRAFT_ONLY);
		const { id } = await createTemplate(t, full.key);
		const path = `/api/v1/templates/${id}`;
		const refused = await request(t, draft.key, 'POST', `${path}/publish`);
		expect((await refusal('publishTemplate', refused, 403, 'missing_scope')).data['scope']).toBe(
			'templates:publish'
		);

		await request(t, full.key, 'POST', `${path}/publish`);
		for (const [operationId, method, suffix, body] of [
			['updateTemplate', 'PUT', '?whilePublished=true', TEMPLATE],
			[
				'editTemplateBlocks',
				'POST',
				'/blocks?whilePublished=true',
				{ operations: [{ op: 'remove', blockId: 'outro' }] },
			],
			['deleteTemplate', 'DELETE', '', undefined],
		] as const) {
			const res = await request(t, draft.key, method, `${path}${suffix}`, body);
			await refusal(operationId, res, 403, 'missing_scope');
		}
		expect((await rowOf(t, id))?.status).toBe('published');
	});

	it('cannot change a draft template a scheduled campaign sends', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const { id } = await createTemplate(t, key);
		const campaignId = await insertCampaign(t, id, 'scheduled');
		const path = `/api/v1/templates/${id}`;
		await refusal(
			'updateTemplate',
			await request(t, key, 'PUT', path, TEMPLATE),
			403,
			'missing_scope'
		);
		await t.run((ctx) => ctx.db.patch(campaignId, { status: 'draft' }));
		await success('updateTemplate', await request(t, key, 'PUT', path, TEMPLATE));
	});

	it('cannot change a saved block a published template links', async () => {
		const t = setupTest();
		const full = await seedKey(t, FULL);
		const draft = await seedKey(t, DRAFT_ONLY);
		const footer = await success(
			'createSavedBlock',
			await request(t, full.key, 'POST', '/api/v1/saved-blocks', {
				name: 'Footer',
				blocks: [text('f', '<p>Old footer</p>')],
			})
		);
		const savedBlockId = footer.block.id;
		const { id } = await createTemplate(t, full.key);
		await success(
			'editTemplateBlocks',
			await request(t, full.key, 'POST', `/api/v1/templates/${id}/blocks`, {
				operations: [{ op: 'insert_saved_block', savedBlockId }],
			})
		);
		const update = (html: string) =>
			request(t, draft.key, 'PUT', `/api/v1/saved-blocks/${savedBlockId}`, {
				name: 'Footer',
				blocks: [text('f', html)],
			});
		await success(
			'publishTemplate',
			await request(t, full.key, 'POST', `/api/v1/templates/${id}/publish`)
		);
		await refusal('updateSavedBlock', await update('<p>New footer</p>'), 403, 'missing_scope');
		await refusal(
			'deleteSavedBlock',
			await request(t, draft.key, 'DELETE', `/api/v1/saved-blocks/${savedBlockId}`),
			403,
			'missing_scope'
		);
		await request(t, full.key, 'POST', `/api/v1/templates/${id}/unpublish`);
		await success('updateSavedBlock', await update('<p>New footer</p>'));
	});

	it('a key from before the scope existed still publishes', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY, { isOlderKey: true });
		const { id } = await createTemplate(t, key);
		await success(
			'publishTemplate',
			await request(t, key, 'POST', `/api/v1/templates/${id}/publish`)
		);
	});
});

describe('the content check renders what a write stores', () => {
	const line = text('line', '<p>{{item.name}}</p>');
	const REPEATED = [
		text('intro', '<p>Hello</p>'),
		{
			...line,
			content: { ...line.content, repeat: { variable: 'items', itemAlias: 'item' } },
		},
	];

	it('does not call a repeat the send resolves skipped', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const { issues } = await success(
			'createTransactionalEmail',
			await request(t, key, 'POST', '/api/v1/transactional-emails', {
				name: 'Order',
				slug: 'order',
				subject: 'Your order',
				blocks: REPEATED,
				dataVariablesSchema: { items: 'array' },
			})
		);
		expect(issues.filter((issue: { code: string }) => issue.code === 'RENDER_WARNING')).toEqual([]);
	});

	it('measures the stored HTML: its theme, language, preview text and regions', () => {
		const theme = {
			primaryColor: '#0f766e',
			fontFamily: 'Georgia, serif',
			backgroundColor: '#eeeeee',
			fontUrls: ['https://fonts.example.com/css?family=Inter'],
		};
		const check = checkContent(
			REPEATED,
			{ variableType: 'data', language: 'ar', previewText: 'New arrivals', isLightOnly: undefined },
			theme
		);
		const { html } = renderPublishableEmail(
			{
				content: check.contentJson,
				subject: 'S',
				previewText: 'New arrivals',
				defaultLanguage: 'ar',
			},
			'data',
			theme
		);
		expect(check.htmlBytes).toBe(new TextEncoder().encode(html).length);
	});
});

describe('block edits', () => {
	it('edits, inserts and reuses blocks in one call, and renders the result', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const saved = await success(
			'createSavedBlock',
			await request(t, key, 'POST', '/api/v1/saved-blocks', {
				name: 'Footer',
				blocks: [text('f', '<p>Reused footer</p>')],
			})
		);
		const savedBlockId = saved.block.id;
		const template = await createTemplate(t, key);
		const res = await request(
			t,
			key,
			'POST',
			`/api/v1/templates/${template.id}/blocks`,
			{
				operations: [
					{ op: 'update', blockId: 'intro', content: { html: '<p>Changed intro</p>' } },
					{ op: 'insert_saved_block', savedBlockId },
					{ op: 'insert', blocks: [text('middle', '<p>Middle</p>')], position: { after: 'intro' } },
				],
			},
			{ 'If-Match': `"${template.revision}"` }
		);
		const result = await success('editTemplateBlocks', res);
		expect(result.operations).toHaveLength(3);
		expect(result.template.blocks.map((block: { id: string }) => block.id).slice(0, 3)).toEqual([
			'intro',
			'middle',
			'outro',
		]);
		expect(result.template.blocks[3].savedBlockRef.blockId).toBe(savedBlockId);

		const row = await rowOf(t, template.id);
		expect(row?.linkedBlockIds).toEqual([savedBlockId]);
		for (const html of ['Changed intro', 'Middle', 'Reused footer']) {
			expect(row?.htmlContent).toContain(html);
		}
	});

	it('applies all operations or none, naming the one that failed', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const template = await createTemplate(t, key);
		const res = await request(t, key, 'POST', `/api/v1/templates/${template.id}/blocks`, {
			operations: [
				{ op: 'remove', blockId: 'intro' },
				{ op: 'update', blockId: 'missing', content: { html: 'x' } },
			],
		});
		const error = await refusal('editTemplateBlocks', res, 400, 'block_not_found');
		expect(error.data).toMatchObject({ operation: 1, blockId: 'missing' });
		expect((await rowOf(t, template.id))?.content).toContain('intro');
	});

	it('edits a transactional email the same way, then deletes it', async () => {
		const t = setupTest();
		const { key } = await seedKey(t, DRAFT_ONLY);
		const path = '/api/v1/transactional-emails/order';
		await request(t, key, 'PUT', path, { name: 'Order', subject: 'Hi', blocks: TEMPLATE.blocks });
		const edited = await request(t, key, 'POST', `${path}/blocks`, {
			operations: [{ op: 'move', blockId: 'outro', position: { before: 'intro' } }],
		});
		const { email } = await success('editTransactionalEmailBlocks', edited);
		expect(email.blocks.map((block: { id: string }) => block.id)).toEqual(['outro', 'intro']);
		await success(
			'createTransactionalEmailPreviewLink',
			await request(t, key, 'POST', `${path}/preview-link`)
		);
		await success('deleteTransactionalEmail', await request(t, key, 'DELETE', path));
		expect((await request(t, key, 'GET', path)).status).toBe(404);
	});
});
