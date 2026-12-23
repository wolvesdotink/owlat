/**
 * The renderer refresh (`emailBlocks/rendererRefresh.ts`): one pass per
 * renderer version queues every email whose HTML an older renderer produced,
 * and each job replaces the HTML without touching anything an author owns.
 *
 * The workpool component is not registered in convex-test, so the pool is a
 * recorder; `runQueued` runs the recorded jobs the way the pool would, handing
 * a failure to the job's `onComplete`.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EmailScannerModule from '@owlat/email-scanner';
import type * as SessionOrganization from '../lib/sessionOrganization';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { CURRENT_RENDERER_VERSION } from '../lib/constants';
import { rerenderBlocksPool } from '../emailBlocks/renderingPool';
import { PAGE_SIZE, RENDERER_REFRESH } from '../emailBlocks/rendererRefresh';
import {
	createTestCampaign,
	createTestEmailTemplate,
	createTestTransactionalEmail,
} from './factories';

vi.mock('../emailBlocks/renderingPool', async () => {
	const actual = await vi.importActual('../emailBlocks/renderingPool');
	return { ...actual, rerenderBlocksPool: { enqueueAction: vi.fn().mockResolvedValue(undefined) } };
});

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual<typeof SessionOrganization>('../lib/sessionOrganization');
	const session = { userId: 'test-user', role: 'owner', activeOrganizationId: 'org-1' };
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue(session),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue(session),
		getBetterAuthSessionWithRole: vi.fn().mockResolvedValue(session),
		requireOrgPermission: vi.fn().mockResolvedValue(session),
	};
});

// The verdict follows a marker in the HTML, so each case says what it scans.
vi.mock('@owlat/email-scanner', async (importOriginal) => {
	const original = await importOriginal<typeof EmailScannerModule>();
	return {
		...original,
		scanContent: vi.fn((_subject: string, html: string) => {
			const level = html.includes('BLOCKED-MARKER')
				? 'blocked'
				: html.includes('SUSPICIOUS-MARKER')
					? 'suspicious'
					: 'clean';
			const score = { blocked: 80, suspicious: 25, clean: 0 }[level];
			return { score, pass: level === 'clean', flags: [], level };
		}),
	};
});

const modules = import.meta.glob('../**/*.*s');
type Harness = TestConvex<typeof schema>;
type EmailId = Id<'emailTemplates'> | Id<'transactionalEmails'>;

const OLD_HTML = '<p>Old render</p>';
const blocks = (html: string) => JSON.stringify([{ id: 'b1', type: 'text', content: { html } }]);
/** An email last rendered by the renderer before this one. */
const outdated = (overrides: Record<string, unknown> = {}) => ({
	content: blocks('Hello'),
	htmlContent: OLD_HTML,
	rendererVersion: CURRENT_RENDERER_VERSION - 1,
	updatedAt: 1_000,
	...overrides,
});

const addTemplate = (t: Harness, overrides: Record<string, unknown> = {}) =>
	t.run((ctx) => ctx.db.insert('emailTemplates', createTestEmailTemplate(outdated(overrides))));
const addTransactional = (t: Harness, overrides: Record<string, unknown> = {}) =>
	t.run((ctx) =>
		ctx.db.insert('transactionalEmails', createTestTransactionalEmail(outdated(overrides)))
	);
const get = <Id_ extends EmailId>(t: Harness, id: Id_) => t.run((ctx) => ctx.db.get(id));

const refresh = internal.emailBlocks.rendererRefresh;
type JobArgs = (typeof internal.emailBlocks.rendering.refreshEmail)['_args'];
const queuedJobs = () =>
	vi.mocked(rerenderBlocksPool.enqueueAction).mock.calls.map((call) => call[2] as JobArgs);
const queuedIds = () => queuedJobs().map((job) => job.target.id);

/** Run the cron and its page chain; jobs are only recorded. */
async function walk(t: Harness) {
	const result = await t.mutation(refresh.ensure, {});
	await t.finishAllScheduledFunctions(vi.runAllTimers);
	return result;
}

/** Run every recorded job, reporting a failure to its `onComplete`. */
async function runQueued(t: Harness) {
	const jobs = queuedJobs();
	vi.mocked(rerenderBlocksPool.enqueueAction).mockClear();
	for (const job of jobs) {
		const failure = await t.action(internal.emailBlocks.rendering.refreshEmail, job).then(
			() => null,
			(error: Error) => error.message
		);
		if (failure !== null) {
			await t.mutation(refresh.onRefreshComplete, {
				workId: 'work-1' as never,
				context: job,
				result: { kind: 'failed', error: failure },
			});
		}
	}
}

const ledger = (t: Harness) =>
	t.run((ctx) =>
		ctx.db
			.query('migrationRuns')
			.withIndex('by_migration', (q) => q.eq('migration', RENDERER_REFRESH))
			.unique()
	);
const audits = (t: Harness) => t.run((ctx) => ctx.db.query('auditLogs').collect());

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(Date.UTC(2026, 11, 1));
	vi.mocked(rerenderBlocksPool.enqueueAction).mockClear();
});
afterEach(() => vi.useRealTimers());

describe('the pass', () => {
	it('queues older and unstamped emails of both tables once, and nothing else', async () => {
		const t = convexTest(schema, modules);
		const template = await addTemplate(t);
		const unstamped = await addTemplate(t, { rendererVersion: undefined });
		const transactional = await addTransactional(t, { status: 'published' });
		await addTemplate(t, { rendererVersion: CURRENT_RENDERER_VERSION });
		await addTemplate(t, { htmlContent: undefined });
		await addTemplate(t, { deletedAt: 5 });

		expect(await walk(t)).toEqual({ started: true });

		expect(queuedIds().sort()).toEqual([template, unstamped, transactional].sort());
		expect(await ledger(t)).toMatchObject({
			status: 'completed',
			mode: `renderer-${CURRENT_RENDERER_VERSION}`,
			scannedCount: 6,
			changedCount: 3,
		});
		// Not flagged stale: that would refuse a publish until the job has run.
		expect((await get(t, template))?.htmlRenderState).toBeUndefined();

		// Still outdated (no job has run), yet the finished pass is not repeated.
		expect(await walk(t)).toEqual({ started: false });
		expect(queuedJobs()).toHaveLength(3);
	});

	it.each(['completed', 'running'] as const)(
		"starts over after an upgrade when the previous version's pass is %s",
		async (status) => {
			const t = convexTest(schema, modules);
			const template = await addTemplate(t);
			await t.run((ctx) =>
				ctx.db.insert('migrationRuns', {
					migration: RENDERER_REFRESH,
					introducedIn: 'renderer-1',
					mode: 'renderer-1',
					status,
					generation: 4,
					cursor: 'transactionalEmails:',
					pageCount: 9,
					scannedCount: 9,
					changedCount: 9,
					startedAt: Date.now(),
					updatedAt: Date.now(),
				})
			);

			expect(await walk(t)).toEqual({ started: true });
			expect(queuedIds()).toEqual([template]);
			expect(await ledger(t)).toMatchObject({ status: 'completed', changedCount: 1 });
		}
	);

	it('leaves a moving pass to its chain and resumes a stalled one from its cursor', async () => {
		const t = convexTest(schema, modules);
		for (let i = 0; i < PAGE_SIZE + 1; i++) await addTemplate(t);
		await t.mutation(refresh.ensure, {});
		const { generation } = (await ledger(t))!;
		await t.mutation(refresh.processPage, { table: 'emailTemplates', cursor: null, generation });

		expect(await t.mutation(refresh.ensure, {})).toEqual({ started: false });
		vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
		expect(await t.mutation(refresh.ensure, {})).toEqual({ started: true });
		await t.finishAllScheduledFunctions(vi.runAllTimers);

		// The superseded chain's pages did nothing: each email was queued once.
		expect(new Set(queuedIds()).size).toBe(PAGE_SIZE + 1);
		expect(queuedJobs()).toHaveLength(PAGE_SIZE + 1);
	});

	it.each([
		['not JSON', 'not json'],
		['no blocks', '[]'],
		['another document shape', JSON.stringify({ html: '<p>Hi</p>' })],
		['a block type the renderer does not know', JSON.stringify([{ id: 'x', type: 'legacy' }])],
		['a null entry', '[null]'],
	])('leaves an email whose content is %s', async (_name, content) => {
		const t = convexTest(schema, modules);
		const template = await addTemplate(t, { content });

		await walk(t);

		expect(queuedJobs()).toHaveLength(0);
		expect((await get(t, template))?.htmlContent).toBe(OLD_HTML);
		expect(await ledger(t)).toMatchObject({ status: 'completed' });
	});

	it('queues a template restored after the pass', async () => {
		const t = convexTest(schema, modules);
		const templateId = await addTemplate(t, { deletedAt: Date.now() });
		await walk(t);
		expect(queuedJobs()).toHaveLength(0);

		await t.mutation(api.emailTemplates.emails.restore, { templateId });

		expect(queuedIds()).toEqual([templateId]);
	});
});

describe('a refreshed email', () => {
	it('gets current HTML and text, and nothing else on the row or in the audit log changes', async () => {
		const t = convexTest(schema, modules);
		const template = await addTemplate(t, { contentRevision: 3, plainTextContent: 'Old text' });
		const before = await get(t, template);

		await walk(t);
		// Sends keep the old HTML until the job lands.
		expect((await get(t, template))?.htmlContent).toBe(OLD_HTML);
		await runQueued(t);

		const after = await get(t, template);
		expect(after?.htmlContent).toContain('Hello');
		expect(after?.htmlContent).toContain('<html');
		expect(after?.plainTextContent).toContain('Hello');
		// `updatedAt` and `contentRevision` among them: an open editor can still save.
		expect(after).toEqual({
			...before,
			htmlContent: after?.htmlContent,
			plainTextContent: after?.plainTextContent,
			rendererVersion: CURRENT_RENDERER_VERSION,
			htmlRenderState: { stale: false },
		});
		expect(await audits(t)).toEqual([]);
	});

	it('keeps a hand-written text body', async () => {
		const t = convexTest(schema, modules);
		const template = await addTemplate(t, {
			plainTextOverride: 'Mine',
			plainTextContent: 'Mine',
		});
		await walk(t);
		await runQueued(t);
		expect(await get(t, template)).toMatchObject({
			plainTextOverride: 'Mine',
			plainTextContent: 'Mine',
			rendererVersion: CURRENT_RENDERER_VERSION,
		});
	});

	it('keeps the HTML of a language it cannot render, and the older version with it', async () => {
		const t = convexTest(schema, modules);
		const french = { htmlContent: '<p>Bonjour</p>', subject: 'Bonjour' };
		const template = await addTemplate(t, {
			defaultLanguage: 'en',
			supportedLanguages: ['en', 'de', 'fr'],
			translations: JSON.stringify({ de: { subject: 'Hallo', blocks: { b1: { html: 'Hallo' } } } }),
			htmlTranslations: JSON.stringify({
				de: { htmlContent: '<p>Alt</p>', subject: 'Hallo' },
				fr: french,
			}),
		});

		await walk(t);
		await runQueued(t);

		const row = await get(t, template);
		const languages = JSON.parse(row?.htmlTranslations ?? '{}');
		expect(languages.fr).toEqual(french);
		expect(languages.de.htmlContent).toContain('<html');
		expect(row?.rendererVersion).toBe(CURRENT_RENDERER_VERSION - 1);
		expect(await audits(t)).toEqual([]);
		// The mixed row stays below the current version without being queued forever.
		expect(await walk(t)).toEqual({ started: false });
		expect(queuedJobs()).toHaveLength(0);
	});

	it('is left to a save that landed first', async () => {
		const t = convexTest(schema, modules);
		const templateId = await addTemplate(t);
		await walk(t);
		await t.mutation(api.emailTemplates.emails.update, {
			templateId,
			content: blocks('Edited'),
		});
		const saved = await get(t, templateId);

		await runQueued(t);

		expect(await get(t, templateId)).toEqual(saved);
		expect(saved?.htmlContent).toContain('Edited');
	});

	it('is rendered again when its content moved without a render', async () => {
		const t = convexTest(schema, modules);
		const id = await addTemplate(t, { contentRevision: 2 });
		const outcome = await t.mutation(refresh.patchRefreshedHtml, {
			target: { table: 'emailTemplates', id },
			htmlContent: '<p>From revision 1</p>',
			expectedContentRevision: 1,
			rendererVersion: CURRENT_RENDERER_VERSION,
		});
		expect(outcome).toBe('moved');
		expect((await get(t, id))?.htmlContent).toBe(OLD_HTML);
	});

	it('leaves campaign archives and share links as they were', async () => {
		const t = convexTest(schema, modules);
		const templateId = await addTemplate(t);
		const campaignId = await t.run((ctx) =>
			ctx.db.insert(
				'campaigns',
				createTestCampaign({
					status: 'sent',
					emailTemplateId: templateId,
					archiveHtmlContent: OLD_HTML,
				})
			)
		);
		const { shareLinkId } = await t.mutation(api.shareLinks.links.createShareLink, {
			emailTemplateId: templateId,
		});
		const link = await t.run((ctx) => ctx.db.get(shareLinkId));
		const campaign = await t.run((ctx) => ctx.db.get(campaignId));

		await walk(t);
		await runQueued(t);

		expect((await get(t, templateId))?.htmlContent).not.toBe(OLD_HTML);
		expect(await t.run((ctx) => ctx.db.get(shareLinkId))).toEqual(link);
		expect(await t.run((ctx) => ctx.db.get(campaignId))).toEqual(campaign);
	});
});

describe('content scans', () => {
	it('keeps an approved suspicious email published and refreshes it', async () => {
		const t = convexTest(schema, modules);
		const email = await addTransactional(t, {
			status: 'published',
			content: blocks('SUSPICIOUS-MARKER'),
			htmlContent: '<p>SUSPICIOUS-MARKER</p>',
		});
		await walk(t);
		await runQueued(t);
		expect(await get(t, email)).toMatchObject({
			status: 'published',
			rendererVersion: CURRENT_RENDERER_VERSION,
		});
		expect(await audits(t)).toEqual([]);
	});

	it.each(['SUSPICIOUS-MARKER', 'BLOCKED-MARKER'])(
		'keeps the live HTML of a published email whose new HTML scans worse (%s)',
		async (marker) => {
			const t = convexTest(schema, modules);
			const email = await addTransactional(t, { status: 'published', content: blocks(marker) });
			const before = await get(t, email);

			await walk(t);
			await runQueued(t);

			expect(await get(t, email)).toEqual(before);
			const rows = await audits(t);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				action: 'email_block.rerender_failed',
				resourceId: email,
			});
			// One failed job per version: the next cron run does not try again.
			expect(await walk(t)).toEqual({ started: false });
			expect(queuedJobs()).toHaveLength(0);
		}
	);

	it('keeps the HTML of a sending campaign when the new HTML scans suspicious', async () => {
		const t = convexTest(schema, modules);
		const templateId = await addTemplate(t, { content: blocks('SUSPICIOUS-MARKER') });
		await t.run((ctx) =>
			ctx.db.insert(
				'campaigns',
				createTestCampaign({ status: 'sending', emailTemplateId: templateId })
			)
		);
		const before = await get(t, templateId);
		await walk(t);
		await runQueued(t);
		expect(await get(t, templateId)).toEqual(before);
	});
});

describe('publishing', () => {
	it('works while a refresh is queued and after one failed', async () => {
		const t = convexTest(schema, modules);
		const templateId = await addTemplate(t, { status: 'draft' });
		await walk(t);
		await t.mutation(refresh.onRefreshComplete, {
			workId: 'work-1' as never,
			context: queuedJobs()[0]!,
			result: { kind: 'failed', error: 'boom' },
		});
		await t.mutation(api.emailTemplates.emails.publish, { templateId });
		expect(await get(t, templateId)).toMatchObject({
			status: 'published',
			rendererVersion: CURRENT_RENDERER_VERSION,
		});
	});
});
