/**
 * Renderer refresh: saved emails get the HTML of the current renderer without
 * anyone saving them again.
 *
 * Emails store rendered HTML stamped with the renderer version that produced it
 * (lib/rendererVersion.ts), and sends use the stored HTML. When
 * `EMAIL_RENDERER_VERSION` goes up, the cron's {@link ensure} starts one pass
 * for that version: it walks `emailTemplates`, then `transactionalEmails`, and
 * queues every email an older renderer rendered on the saved-block rerender
 * pool. Bumping the version is all a renderer change has to do.
 *
 * The pass does not set `htmlRenderState.stale`. That flag means the HTML no
 * longer matches the content, and it refuses a publish; here the content has
 * not changed, publishing renders with the current renderer anyway, and an
 * email whose refresh fails must stay publishable. Sends use the stored HTML
 * until the new HTML replaces it in one patch.
 *
 * Each email gets one job per version, retried by the pool. One that still
 * fails keeps its HTML, is recorded in the audit log, and is tried again at
 * its next save or the next version. Progress is on the migration ledger row
 * {@link RENDERER_REFRESH}, whose `mode` names the version the pass is for.
 */

import { v, type Infer } from 'convex/values';
import { vOnCompleteArgs } from '@convex-dev/workpool';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwInvalidState } from '../_utils/errors';
import { scanLiveTemplateWrite } from '../emailTemplates/liveContentScan';
import { recordAuditLog } from '../lib/auditLog';
import { CURRENT_RENDERER_VERSION } from '../lib/constants';
import { currentContentRevision } from '../lib/contentRevision';
import {
	beginMigrationRun,
	isCurrentMigrationPage,
	readMigrationRun,
	recordMigrationPage,
	scheduleMigrationPage,
} from '../lib/migrationLedger';
import { needsRendererRefresh } from '../lib/publishableEmailRender';
import { UNSTAMPED_RENDERER_VERSION } from '../lib/rendererVersion';
import { logInfo, logWarn } from '../lib/runtimeLog';
import { refreshTargetValidator } from '../lib/validators/templates';
import { internalMutation } from '../lib/writeFence';
import { SCAN_LEVEL_RANK, scanPublishableVariants } from '../transactional/lifecycleReducer';
import { patchRenderedHtml, rerenderBlocksPool, type RerenderPatchOutcome } from './renderingPool';

/** The pass's row in the migration ledger. */
export const RENDERER_REFRESH = 'renderer_html_refresh';
const PASS = `renderer-${CURRENT_RENDERER_VERSION}`;

/** Rows per page: each can be close to the 1 MiB document limit. */
export const PAGE_SIZE = 4;
/**
 * Pause after a page that queued jobs. A saved-block edit blocks publishing
 * until its job on the same pool has run, so the pass must not fill the pool.
 */
const PAGE_PAUSE_MS = 5_000;
/** A pass whose ledger row has not moved for this long lost its page chain. */
const RESUME_AFTER_MS = 60 * 60 * 1000;

const tableValidator = v.union(v.literal('emailTemplates'), v.literal('transactionalEmails'));
type Table = Infer<typeof tableValidator>;
type RefreshTarget = Infer<typeof refreshTargetValidator>;

/** The ledger keeps one cursor for both tables: `<table>:<that table's cursor>`. */
function decodeCursor(stored: string | undefined): { table: Table; cursor: string | null } {
	const [, table, cursor] = /^(emailTemplates|transactionalEmails):(.*)$/s.exec(stored ?? '') ?? [];
	return { table: (table as Table | undefined) ?? 'emailTemplates', cursor: cursor || null };
}

/** Queue one email on the saved-block rerender pool. */
export async function queueRendererRefresh(ctx: MutationCtx, target: RefreshTarget): Promise<void> {
	await rerenderBlocksPool.enqueueAction(
		ctx,
		internal.emailBlocks.rendering.refreshEmail,
		{ target },
		{
			onComplete: internal.emailBlocks.rendererRefresh.onRefreshComplete,
			context: { target },
		}
	);
}

async function queuePage(ctx: MutationCtx, table: Table, cursor: string | null) {
	if (table === 'emailTemplates') {
		const result = await ctx.db.query(table).paginate({ numItems: PAGE_SIZE, cursor });
		const outdated = result.page.filter(needsRendererRefresh);
		for (const { _id: id } of outdated) await queueRendererRefresh(ctx, { table, id });
		return { ...result, queued: outdated.length };
	}
	const result = await ctx.db.query(table).paginate({ numItems: PAGE_SIZE, cursor });
	const outdated = result.page.filter(needsRendererRefresh);
	for (const { _id: id } of outdated) await queueRendererRefresh(ctx, { table, id });
	return { ...result, queued: outdated.length };
}

/** Queue one page's outdated emails and schedule the next page. */
export const processPage = internalMutation({
	args: {
		table: tableValidator,
		cursor: v.union(v.string(), v.null()),
		generation: v.number(),
	},
	handler: async (ctx, args): Promise<void> => {
		const run = await readMigrationRun(ctx, RENDERER_REFRESH);
		if (!isCurrentMigrationPage(run, args.generation)) return;

		const page = await queuePage(ctx, args.table, args.cursor);
		const isTableHandover = page.isDone && args.table === 'emailTemplates';
		const next = isTableHandover
			? { table: 'transactionalEmails' as const, cursor: null }
			: { table: args.table, cursor: page.continueCursor };
		const isDone = page.isDone && !isTableHandover;
		await recordMigrationPage(ctx, run, {
			cursor: `${next.table}:${next.cursor ?? ''}`,
			isDone,
			scanned: page.page.length,
			changed: page.queued,
		});
		if (isDone) {
			logInfo('renderer_refresh.walked', {
				rendererVersion: CURRENT_RENDERER_VERSION,
				queued: run.changedCount + page.queued,
			});
			return;
		}
		await scheduleMigrationPage(
			ctx,
			run,
			page.queued > 0 ? PAGE_PAUSE_MS : 0,
			internal.emailBlocks.rendererRefresh.processPage,
			{ ...next, generation: run.generation }
		);
	},
});

/**
 * The cron's entry: start the pass for this renderer version, or resume one
 * whose chain died. A pass left by another version is replaced from the start.
 */
export const ensure = internalMutation({
	args: {},
	handler: async (ctx): Promise<{ started: boolean }> => {
		const existing = await readMigrationRun(ctx, RENDERER_REFRESH);
		const isThisVersion = existing?.mode === PASS;
		if (existing && isThisVersion) {
			if (existing.status === 'completed') return { started: false };
			if (existing.updatedAt > Date.now() - RESUME_AFTER_MS) return { started: false };
		}
		const begun = await beginMigrationRun(ctx, {
			migration: RENDERER_REFRESH,
			introducedIn: PASS,
			mode: PASS,
			restart: !isThisVersion,
		});
		if (!begun) return { started: false };
		await scheduleMigrationPage(ctx, begun, 0, internal.emailBlocks.rendererRefresh.processPage, {
			...decodeCursor(begun.cursor),
			generation: begun.generation,
		});
		return { started: true };
	},
});

function parseEntries(blob: string | undefined): Record<string, unknown> {
	if (!blob) return {};
	try {
		const parsed: unknown = JSON.parse(blob);
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/**
 * The rendered translations over the stored ones. A language the render left
 * out (its overlay is missing or unreadable) keeps the HTML it sends today
 * instead of falling back to the default language.
 */
function mergeTranslations(stored: string | undefined, rendered: string | undefined) {
	const before = parseEntries(stored);
	const after = parseEntries(rendered);
	const hasOlderHtml = Object.keys(before).some((language) => after[language] === undefined);
	return {
		htmlTranslations: hasOlderHtml ? JSON.stringify({ ...before, ...after }) : rendered,
		hasOlderHtml,
	};
}

/**
 * Refuse HTML that scans worse than the HTML it replaces on a published email
 * or one in review. The saved-block path moves a suspicious email to review,
 * which stops its sends; here nobody changed the content, and an email an admin
 * approved in spite of its score would go back to review with every version.
 */
function assertScansNoWorse(
	before: Doc<'transactionalEmails'>,
	after: Doc<'transactionalEmails'>
): void {
	if (before.status === 'draft') return;
	const scan = (row: Doc<'transactionalEmails'>) =>
		scanPublishableVariants(row.subject, row.htmlContent ?? '', row.htmlTranslations);
	const next = scan(after);
	if (next.level === 'clean') return;
	if (
		next.level !== 'blocked' &&
		SCAN_LEVEL_RANK[next.level] <= SCAN_LEVEL_RANK[scan(before).level]
	) {
		return;
	}
	throwInvalidState(
		`Content ${next.level} by our content scanner (score: ${next.score}/100) after a renderer update. ` +
			'The email keeps its previous HTML; review its content, then save it again.',
		{ scanScore: next.score }
	);
}

/** Store the refreshed HTML, unless the row moved on since it was rendered. */
export const patchRefreshedHtml = internalMutation({
	args: {
		target: refreshTargetValidator,
		htmlContent: v.string(),
		htmlTranslations: v.optional(v.string()),
		/** Absent when the author wrote their own text body, which stays. */
		plainTextContent: v.optional(v.string()),
		expectedContentRevision: v.number(),
		rendererVersion: v.number(),
	},
	handler: async (ctx, { target, ...args }): Promise<RerenderPatchOutcome> => {
		const row = await ctx.db.get(target.id);
		if (!row) return 'gone';
		if (!needsRendererRefresh(row)) return 'superseded';
		// A write that moved the revision without rendering (a saved block renamed
		// or detached) leaves the old HTML behind: render again.
		if (currentContentRevision(row) !== args.expectedContentRevision) return 'moved';

		const { htmlTranslations, hasOlderHtml } = mergeTranslations(
			row.htmlTranslations,
			args.htmlTranslations
		);
		const outcome = await patchRenderedHtml(ctx, target.id, {
			...args,
			htmlTranslations,
			// The row records the oldest renderer any of its HTML came from.
			rendererVersion: hasOlderHtml
				? (row.rendererVersion ?? UNSTAMPED_RENDERER_VERSION)
				: args.rendererVersion,
		});
		// Both scans throw to refuse, which rolls the patch back.
		if (target.table === 'emailTemplates') {
			await scanLiveTemplateWrite(ctx, target.id, 'rerender');
		} else {
			const patched = await ctx.db.get(target.id);
			if (patched) assertScansNoWorse(row as Doc<'transactionalEmails'>, patched);
		}
		return outcome;
	},
});

/** Record an email whose refresh failed on every attempt. It keeps its HTML. */
export const onRefreshComplete = internalMutation({
	args: vOnCompleteArgs(v.object({ target: refreshTargetValidator })),
	handler: async (ctx, { result, context: { target } }): Promise<void> => {
		if (result.kind !== 'failed') return;
		const row = await ctx.db.get(target.id);
		if (!row || !needsRendererRefresh(row)) return;
		const error = (result.error || 'unknown').slice(0, 256);
		logWarn('renderer_refresh.failed', { table: target.table, id: target.id, error });
		await recordAuditLog(ctx, {
			userId: 'system:rerender_pool',
			action: 'email_block.rerender_failed',
			resource: 'email_block',
			resourceId: target.id,
			details: {
				consumerKind: target.table === 'emailTemplates' ? 'email_template' : 'transactional_email',
				rendererVersion: CURRENT_RENDERER_VERSION,
				error,
			},
		});
	},
});
