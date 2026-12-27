/**
 * Publishable email — the pieces `emailTemplates` and `transactionalEmails`
 * share. The two tables carry the same editor columns (blocks, rendered HTML,
 * text/plain body, translation overlays, saved-block links, render state), so
 * the rules for editing, publishing and duplicating them live here once and
 * each `emails.ts` keeps only its table-specific fields.
 *
 * Status transitions stay in each table's lifecycle module; this
 * module only computes what those transitions and the editor `update`
 * mutations write.
 *
 * The rendered HTML is computed on the server, from the stored (and so
 * sanitized) blocks, by `lib/publishableEmailRender.ts`: the editor save,
 * publish, duplicate, translation writes and the saved-block rerender all
 * call it. HTML a client sends is not stored.
 */

import type { EmailTheme } from '@owlat/shared';
import type { Doc } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwInvalidState } from '../_utils/errors';
import { applyUsageCountDelta } from '../emailBlocks/module';
import { CURRENT_CONTENT_BLOCK_VERSION, CURRENT_RENDERER_VERSION } from './constants';
import { nextContentRevision } from './contentRevision';
import { parkedTextPatch, parseTranslations } from './emailTranslations';
import { carryRenewedBlockOverlays } from './repeatedBlockIds';
import { buildSearchableText } from './queryHelpers';
import { sanitizeStoredBlocksJson, sanitizeTranslationsJson } from './emailContentSanitize';
import {
	loadEmailTheme,
	renderForWrite,
	renderPublishableEmail,
	type PublishableEmailVariableType,
	type RenderablePublishableEmail,
} from './publishableEmailRender';

export type PublishableEmailRow = Doc<'emailTemplates'> | Doc<'transactionalEmails'>;

// ─── Publish invariant guard ────────────────────────────────────────────────

/**
 * Refuse to mutate publishable content on a `published` row unless the caller
 * passes `forceWhilePublished: true`. Consumed by every mutation that touches
 * publishable content on either table. `noun` names the row at the start of the
 * message ('Template', 'Transactional email').
 *
 * The editors show this refusal to the author, so it says what to do and never
 * names the flag, which only code can pass.
 */
export function assertEditableForPublishableChange(
	row: { status: string },
	noun: string,
	force?: boolean
): void {
	if (row.status === 'published' && !force) {
		throwInvalidState(`${noun} is published. Unpublish it before you change it.`, {
			action: 'unpublish',
			messageKey: 'shared.useEmailEditorBridge.publishedNotSaved',
		});
	}
}

// ─── Publish ────────────────────────────────────────────────────────────────

/**
 * The HTML a publish puts live: rendered here from the row's stored blocks and
 * translation overlays, in the same transaction as the status change.
 *
 * Neither client HTML nor the row's stored HTML is used. The editor sends the
 * HTML of the row it last saw, and a saved-block rerender can replace the
 * row's HTML without moving its content revision; and a row saved before the
 * server rendered on save may still hold HTML a client sent. Rendering from
 * the blocks covers both, and a row that was never rendered. A row whose HTML
 * is still behind its content (a rerender pending or failed) is refused, as
 * before, so what the editor shows as pending is not published under it.
 *
 * `rendererVersion` is this server's renderer, which produced all of the HTML
 * returned (see lib/rendererVersion.ts).
 *
 * The text/plain body is absent when the author wrote their own. A publish
 * stores it with the HTML: the refresh after a renderer change skips a row
 * stamped with this version, so a text from an older server would stay.
 */
export function publishedRender(
	row: Pick<PublishableEmailRow, 'htmlRenderState'> & RenderablePublishableEmail,
	render: { variableType: PublishableEmailVariableType; theme: EmailTheme | undefined }
): {
	html: { htmlContent: string; htmlTranslations?: string; rendererVersion: number };
	plainTextContent: string | undefined;
} {
	if (row.htmlRenderState?.stale) {
		throwInvalidState(
			'A saved block this email uses changed and its HTML is still being updated, so it was not published. Try again in a moment.',
			{
				reason: 'html_render_pending',
				messageKey: 'dashboard.send.emails.detail.edit.toasts.htmlStillRendering',
			}
		);
	}
	const rendered = renderForWrite(row, render.variableType, render.theme);
	return {
		html: {
			htmlContent: rendered.html,
			htmlTranslations: rendered.htmlTranslations,
			rendererVersion: CURRENT_RENDERER_VERSION,
		},
		plainTextContent: rendered.plainTextContent,
	};
}

// ─── Duplicate ──────────────────────────────────────────────────────────────

/**
 * Columns a copy never inherits: identity, publish state, timestamps,
 * per-row bookkeeping and the render state (the copy is rendered fresh).
 */
const NOT_DUPLICATED = [
	'_id',
	'_creationTime',
	'status',
	'publishedAt',
	'createdAt',
	'updatedAt',
	'searchableText',
	'contentRevision',
	'sendCount',
	'seedTag',
	'htmlRenderState',
] as const;

type NotDuplicated = (typeof NOT_DUPLICATED)[number];

/**
 * The columns a duplicate copies from its source: every column except the ones
 * in `NOT_DUPLICATED`, so a column added to either table is copied by default
 * instead of silently dropped.
 *
 * Text-block HTML in the copied content and translation overlays is sanitized,
 * as on every other content write, and the copy's HTML is rendered from that
 * sanitized content rather than copied: the source's stored HTML may be behind
 * its content (a pending saved-block rerender) or, on a row saved before the
 * server rendered on save, HTML a client sent.
 *
 * The caller sets the copy's name (and slug), `searchableText`,
 * `status: 'draft'`, `createdAt` and `updatedAt`.
 */
export function duplicateEmailFields<T extends PublishableEmailRow>(
	row: T,
	render: { variableType: PublishableEmailVariableType; theme: EmailTheme | undefined }
): Omit<T, NotDuplicated> {
	const copy: Record<string, unknown> = { ...row };
	for (const key of NOT_DUPLICATED) delete copy[key];
	const content = sanitizeStoredBlocksJson(row.content);
	const translations =
		row.translations === undefined ? undefined : sanitizeTranslationsJson(row.translations);
	copy['content'] = content;
	if (translations !== undefined) copy['translations'] = translations;
	try {
		const rendered = renderPublishableEmail(
			{ ...row, content, translations },
			render.variableType,
			render.theme
		);
		copy['htmlContent'] = rendered.html;
		copy['htmlTranslations'] = rendered.htmlTranslations;
		copy['rendererVersion'] = CURRENT_RENDERER_VERSION;
		if (rendered.plainTextContent !== undefined) {
			copy['plainTextContent'] = rendered.plainTextContent;
		}
	} catch {
		// Blocks the renderer cannot handle: the copy starts unrendered, like a
		// row created outside the editor, and its publish is refused until it
		// renders. The duplicate itself still succeeds.
		delete copy['htmlContent'];
		delete copy['htmlTranslations'];
		delete copy['rendererVersion'];
	}
	copy['contentBlockVersion'] = row.contentBlockVersion ?? CURRENT_CONTENT_BLOCK_VERSION;
	return copy as Omit<T, NotDuplicated>;
}

// ─── Editor update ──────────────────────────────────────────────────────────

/** The editable fields both tables accept on `update`. */
export interface EditableEmailArgs {
	name?: string;
	subject?: string;
	previewText?: string;
	/** `null` clears the email's own choice, so it follows the brand kit again. */
	isLightOnly?: boolean | null;
	content?: string;
	htmlContent?: string;
	// text/plain alternative shipped with the html. `plainTextContent` is the
	// effective body; `plainTextOverride` records the author's own text so the
	// editor can tell the two apart. An EMPTY `plainTextOverride` is the
	// editor's "revert to generated" signal and clears the column.
	plainTextContent?: string;
	plainTextOverride?: string;
	defaultLanguage?: string;
	supportedLanguages?: string[];
	translations?: string;
	htmlTranslations?: string;
	/** Ignored, like the HTML: the stored HTML is stamped with this server's renderer. */
	rendererVersion?: number;
	linkedBlockIds?: string[];
}

export interface EditableEmailPatch {
	name?: string;
	subject?: string;
	previewText?: string;
	isLightOnly?: boolean | undefined;
	content?: string;
	htmlContent?: string;
	plainTextContent?: string;
	plainTextOverride?: string;
	defaultLanguage?: string;
	supportedLanguages?: string[];
	translations?: string;
	htmlTranslations?: string;
	rendererVersion?: number;
	linkedBlockIds?: string[];
	searchableText?: string;
	parkedPlainText?: Record<string, string>;
	htmlRenderState?: { stale: boolean };
	contentRevision: number;
	updatedAt: number;
}

/**
 * The update arguments that change what the rendered HTML and text/plain body
 * are built from, or that carry client-rendered output the server replaces
 * with its own render. `subject` is one: each translation's HTML entry falls
 * back to the default subject. `previewText` is rendered into the HTML as its
 * hidden preheader.
 */
const RENDER_INPUTS = [
	'content',
	'subject',
	'previewText',
	'isLightOnly',
	'htmlContent',
	'htmlTranslations',
	'plainTextContent',
	'plainTextOverride',
	'translations',
	'supportedLanguages',
	'defaultLanguage',
] as const satisfies ReadonlyArray<keyof EditableEmailArgs>;

/** The columns a table folds into `searchableText`, in order. */
type SearchableField = 'name' | 'subject' | 'slug';

/**
 * The content columns an edit stores, as it stores them: the subject and
 * preview text trimmed, text-block HTML in the blocks and the translation
 * overlays sanitized (lib/emailContentSanitize.ts). Only the fields given are
 * returned. The API's render (`publicApi/render.ts`) reads its input through
 * this too, so it renders what a save of the same content would store.
 */
export function storedContentFields(
	args: Pick<EditableEmailArgs, 'subject' | 'previewText' | 'content' | 'translations'>
): Pick<EditableEmailPatch, 'subject' | 'previewText' | 'content' | 'translations'> {
	return {
		...(args.subject !== undefined && { subject: args.subject.trim() }),
		...(args.previewText !== undefined && { previewText: args.previewText.trim() }),
		...(args.content !== undefined && { content: sanitizeStoredBlocksJson(args.content) }),
		...(args.translations !== undefined && {
			translations: sanitizeTranslationsJson(args.translations),
		}),
	};
}

/**
 * Build the patch for the editable fields both tables share, and keep the
 * saved-block usage counts in step with a changed `linkedBlockIds`.
 *
 * `searchableFields` lists the columns the table folds into `searchableText`;
 * the text is rebuilt when any of them is in `args` (a table-specific one such
 * as `slug` is read from `args` too, but patched by the caller).
 *
 * `defaultLanguage` is accepted for older clients but can only relabel a row
 * without translation overlays: with overlays, moving the label would leave
 * the old-language body under the new language, so that change has to go
 * through `setDefaultLanguage`, which swaps the body with the overlay.
 */
export async function buildEditablePatch(
	ctx: MutationCtx,
	row: PublishableEmailRow,
	args: EditableEmailArgs & { slug?: string },
	options: {
		noun: string;
		searchableFields: ReadonlyArray<SearchableField>;
		variableType: PublishableEmailVariableType;
	}
): Promise<EditableEmailPatch> {
	const patch: EditableEmailPatch = {
		contentRevision: nextContentRevision(row),
		updatedAt: Date.now(),
	};

	if (args.defaultLanguage !== undefined) {
		const relabels = args.defaultLanguage !== (row.defaultLanguage ?? 'en');
		if (
			relabels &&
			Object.keys(parseTranslations(args.translations ?? row.translations)).length > 0
		) {
			throwInvalidState(
				`This ${options.noun.toLowerCase()} has translations, so its default language cannot be changed by an update: the body would stay in the old language.`,
				{ reason: 'use_set_default_language' }
			);
		}
		patch.defaultLanguage = args.defaultLanguage;
	}

	if (args.name !== undefined) patch.name = args.name.trim();
	Object.assign(patch, storedContentFields(args));

	if (args.plainTextOverride !== undefined) {
		// Patching a field to `undefined` REMOVES it, which is what "the author
		// cleared the override editor" has to mean; an empty string would keep
		// winning over the generated body forever.
		patch.plainTextOverride = args.plainTextOverride.trim() ? args.plainTextOverride : undefined;
	}

	// `undefined` in a patch removes the column.
	if (args.isLightOnly !== undefined) patch.isLightOnly = args.isLightOnly ?? undefined;
	if (args.supportedLanguages !== undefined) patch.supportedLanguages = args.supportedLanguages;
	if (args.translations === undefined && patch.content !== undefined) {
		// The editor renews repeated Block ids on load: each renewed copy keeps
		// the translation it shared with the original.
		const carried = carryRenewedBlockOverlays(row.content, patch.content, row.translations);
		if (carried !== null) patch.translations = carried;
	}

	if (patch.translations !== undefined && 'parkedPlainText' in row) {
		Object.assign(patch, parkedTextPatch(row, patch.translations));
	}

	// The HTML is rendered here from the blocks being stored, never taken from
	// the client: `htmlContent` / `htmlTranslations` in `args` only say that the
	// caller expects the HTML to follow this write. A write that changes what
	// the HTML is built from renders it too, so the stored HTML always matches
	// the stored (sanitized) content. The text/plain body follows the same
	// render unless the author's override is in effect; only then is the
	// client's `plainTextContent` (the override as the editor sends it) kept.
	if (RENDER_INPUTS.some((field) => args[field] !== undefined)) {
		const plainTextOverride =
			args.plainTextOverride !== undefined ? patch.plainTextOverride : row.plainTextOverride;
		const rendered = renderForWrite(
			{
				content: patch.content ?? row.content,
				subject: patch.subject ?? row.subject,
				previewText: patch.previewText ?? row.previewText,
				isLightOnly: args.isLightOnly !== undefined ? patch.isLightOnly : row.isLightOnly,
				translations: patch.translations ?? row.translations,
				supportedLanguages: patch.supportedLanguages ?? row.supportedLanguages,
				defaultLanguage: patch.defaultLanguage ?? row.defaultLanguage,
				plainTextOverride,
			},
			options.variableType,
			await loadEmailTheme(ctx)
		);
		patch.htmlContent = rendered.html;
		patch.htmlTranslations = rendered.htmlTranslations;
		patch.rendererVersion = CURRENT_RENDERER_VERSION;
		if (rendered.plainTextContent !== undefined) {
			patch.plainTextContent = rendered.plainTextContent;
		} else if (args.plainTextContent !== undefined) {
			patch.plainTextContent = args.plainTextContent;
		}
		// The HTML matches the content again, so a saved-block rerender still
		// pending for the previous revision has nothing left to fix (it no-ops
		// on the moved row).
		if (row.htmlRenderState) patch.htmlRenderState = { stale: false };
	}

	if (args.linkedBlockIds !== undefined) {
		patch.linkedBlockIds = args.linkedBlockIds;
		// A normal editor save patches the row directly (it does NOT route
		// through the lifecycle's create/duplicate effect), so keep saved-block
		// usageCount in sync here by diffing the previous vs. new linked set.
		await applyUsageCountDelta(ctx, row.linkedBlockIds ?? [], args.linkedBlockIds);
	}

	if (options.searchableFields.some((field) => args[field] !== undefined)) {
		const patched = patch as Partial<Record<SearchableField, string>>;
		const stored = row as Partial<Record<SearchableField, string>>;
		patch.searchableText = buildSearchableText(
			...options.searchableFields.map((field) => patched[field] ?? args[field] ?? stored[field])
		);
	}

	return patch;
}

// ─── Translation writes ─────────────────────────────────────────────────────

/** The row columns a translation write can change that a render reads. */
type TranslationRenderInputs = Partial<
	Pick<
		RenderablePublishableEmail,
		| 'content'
		| 'subject'
		| 'previewText'
		| 'translations'
		| 'supportedLanguages'
		| 'defaultLanguage'
		| 'plainTextOverride'
	>
>;

/**
 * A translation mutation's patch with the delivery representations rendered
 * here from the patched row: the default HTML, every language's HTML and the
 * text/plain body (unless the author's override is in effect). The patch's
 * own HTML is replaced, so no client HTML reaches the row, and the HTML always
 * belongs to the same revision as the overlays it was rendered from.
 */
export async function withRenderedTranslations<P extends TranslationRenderInputs>(
	ctx: MutationCtx,
	row: PublishableEmailRow,
	patch: P,
	variableType: PublishableEmailVariableType
): Promise<
	P &
		Pick<
			EditableEmailPatch,
			| 'htmlContent'
			| 'htmlTranslations'
			| 'plainTextContent'
			| 'rendererVersion'
			| 'htmlRenderState'
		>
> {
	const plainTextOverride =
		'plainTextOverride' in patch ? patch.plainTextOverride : row.plainTextOverride;
	const rendered = renderForWrite(
		{
			content: patch.content ?? row.content,
			subject: patch.subject ?? row.subject,
			// A language swap patches `previewText: undefined` to clear the column,
			// so the key's presence, not its value, says the patch sets it.
			previewText: 'previewText' in patch ? patch.previewText : row.previewText,
			isLightOnly: row.isLightOnly,
			translations: patch.translations ?? row.translations,
			supportedLanguages: patch.supportedLanguages ?? row.supportedLanguages,
			defaultLanguage: patch.defaultLanguage ?? row.defaultLanguage,
			plainTextOverride,
		},
		variableType,
		await loadEmailTheme(ctx)
	);
	return {
		...patch,
		htmlContent: rendered.html,
		htmlTranslations: rendered.htmlTranslations,
		rendererVersion: CURRENT_RENDERER_VERSION,
		// A render yields no text while an override is in effect; one this patch
		// brings back is the text to send.
		...(rendered.plainTextContent !== undefined
			? { plainTextContent: rendered.plainTextContent }
			: patch.plainTextOverride !== undefined && { plainTextContent: patch.plainTextOverride }),
		// The HTML matches the content again (see buildEditablePatch).
		...(row.htmlRenderState && { htmlRenderState: { stale: false } }),
	};
}
