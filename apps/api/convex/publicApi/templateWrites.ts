/**
 * What the API's content writes share inside their mutation: the key's write
 * budget, the revision guard, the saved-block links and the block edit.
 */

import { v } from 'convex/values';
import { nanoid } from 'nanoid';
import type { BlockOperationResult, ContentIssue, EmailBlock } from '@owlat/public-contract';
import { editBlocksRequestSchema } from '@owlat/public-contract/schemas';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwConflict, throwInvalidInput, throwInvalidState } from '../_utils/errors';
import { currentContentRevision } from '../lib/contentRevision';
import { decodeStoredTranslations } from '../lib/emailJson';
import { loadEmailTheme } from '../lib/publishableEmailRender';
import { rateLimiter } from '../lib/rateLimiter';
import { parseContentBlocks } from '../emailBlocks/consumers';
import { linkedBlockIdsOf } from '../emailCoediting/target';
import { applyBlockOperations, type SavedBlockSource } from './blockOperations';
import { checkContent, contentRefusal, sizeRefusal } from './templateContent';

/** The audit actor of a write made through an API key, as contact writes name it. */
export const API_KEY_ACTOR = 'api';

export const DEFAULT_LANGUAGE = 'en';

export const isoTime = (ms: number) => new Date(ms).toISOString();

export type RateLimited = { ok: false; reason: 'rate_limited'; retryAfterSeconds: number };

/** Spend one of the key's write tokens, or say how long to wait. Every content write shares the bucket. */
export async function spendWriteToken(
	ctx: MutationCtx,
	keyId: Id<'apiKeys'>
): Promise<{ ok: true } | RateLimited> {
	const { ok, retryAfter } = await rateLimiter.limit(ctx, 'apiTemplateWrite', { key: keyId });
	if (ok) return { ok: true };
	return {
		ok: false,
		reason: 'rate_limited',
		retryAfterSeconds: Math.ceil((retryAfter ?? 1000) / 1000),
	};
}

type EmailRow = Doc<'emailTemplates'> | Doc<'transactionalEmails'>;

export function assertRevision(row: EmailRow, expected: number | undefined): void {
	if (expected === undefined) return;
	const current = currentContentRevision(row);
	if (current === expected) return;
	throwConflict(
		`The email is at revision ${current}, not ${expected}: it changed after you read it. Read it again and reapply your change.`,
		{ reason: 'revision_mismatch', currentRevision: current }
	);
}

export function assertWhilePublished(row: EmailRow, whilePublished: boolean): void {
	if (row.status !== 'published' || whilePublished) return;
	throwInvalidState(
		'The email is published. Send whilePublished=true to change it while it is live, or unpublish it first.',
		{ reason: 'email_published' }
	);
}

/** Refuse a new default language on an email whose blocks would stay in the old one. */
export function assertLanguageKept(row: EmailRow, defaultLanguage: string, languages: string[]) {
	if (defaultLanguage === (row.defaultLanguage ?? DEFAULT_LANGUAGE) || languages.length <= 1) {
		return;
	}
	throwInvalidState(
		'The default language cannot change while the email has translations: the blocks would stay in the old language.',
		{ reason: 'default_language_change', field: 'defaultLanguage' }
	);
}

/** Every language a write stores: the default first, then the translations. */
export function supportedLanguagesOf(translations: string, defaultLanguage: string): string[] {
	const decoded = decodeStoredTranslations(translations);
	const others = decoded.ok
		? Object.keys(decoded.value).filter((lang) => lang !== defaultLanguage)
		: [];
	return [defaultLanguage, ...others];
}

/** The languages of a stored row, the default first. */
export function languagesOf(row: EmailRow): { defaultLanguage: string; languages: string[] } {
	const defaultLanguage = row.defaultLanguage ?? DEFAULT_LANGUAGE;
	const others = (row.supportedLanguages ?? []).filter((lang) => lang !== defaultLanguage);
	return { defaultLanguage, languages: [defaultLanguage, ...others] };
}

/** The stored blocks in the contract's shape. */
export const blocksOf = (content: string) => parseContentBlocks(content) as EmailBlock[];

/**
 * The saved blocks the content links, each checked to exist. A link to a
 * block this instance does not have is refused: the email would never follow
 * the block's changes, and the editor could not show it as linked.
 */
export async function linkedSavedBlocks(ctx: MutationCtx, content: string): Promise<string[]> {
	const blocks = parseContentBlocks(content);
	const ids = linkedBlockIdsOf(blocks as unknown as Parameters<typeof linkedBlockIdsOf>[0]);
	for (const id of ids) {
		const blockId = ctx.db.normalizeId('emailBlocks', id);
		if (!blockId || !(await ctx.db.get(blockId))) {
			const holder = blocks.find(
				(block) => (block.savedBlockRef as { blockId?: unknown } | undefined)?.blockId === id
			);
			throwInvalidInput(`The saved block "${id}" a block links to does not exist`, {
				reason: 'invalid_content',
				field: 'blocks',
				...(holder ? { blockId: holder.id } : {}),
			});
		}
	}
	return ids;
}

/** The arguments of a block edit's mutation, beside the email it names. */
export const blockEditArgs = {
	keyId: v.id('apiKeys'),
	/** The decoded operations as JSON: block content can hold field names Convex values cannot. */
	operationsJson: v.string(),
	expectedRevision: v.optional(v.number()),
	whilePublished: v.boolean(),
	canPublish: v.boolean(),
};

function decodeOperations(operationsJson: string) {
	const request = editBlocksRequestSchema.safeParse({ operations: JSON.parse(operationsJson) });
	if (!request.success) throwInvalidInput('operations is not valid', { field: 'operations' });
	return request.data.operations;
}

/**
 * Apply block operations to a stored email: load the saved blocks they name,
 * edit the blocks, run the content check a full write gets, and resolve the
 * links. The caller stores the result in the same transaction, so nothing can
 * change the email or a saved block in between.
 */
export async function editStoredBlocks(
	ctx: MutationCtx,
	row: EmailRow,
	operationsJson: string,
	variableType: 'data' | 'personalization'
): Promise<{
	content: string;
	linkedBlockIds: string[];
	issues: ContentIssue[];
	operations: BlockOperationResult[];
}> {
	const operations = decodeOperations(operationsJson);
	const savedBlocks = new Map<string, SavedBlockSource>();
	for (const operation of operations) {
		if (operation.op !== 'insert_saved_block' || savedBlocks.has(operation.savedBlockId)) continue;
		const id = ctx.db.normalizeId('emailBlocks', operation.savedBlockId);
		const block = id ? await ctx.db.get(id) : null;
		if (block)
			savedBlocks.set(operation.savedBlockId, { name: block.name, content: block.content });
	}

	const edit = applyBlockOperations(row.content, operations, savedBlocks, () => nanoid(12));
	if (!edit.ok) {
		const { operation, reason, message, blockId } = edit.fault;
		throwInvalidInput(`Operation ${operation} (${operations[operation]?.op}): ${message}`, {
			reason,
			field: `operations.${operation}`,
			operation,
			...(blockId === undefined ? {} : { blockId }),
		});
	}

	const check = checkContent(
		edit.blocks,
		{
			variableType,
			language: row.defaultLanguage,
			previewText: row.previewText,
			isLightOnly: row.isLightOnly,
		},
		await loadEmailTheme(ctx)
	);
	const refusal =
		contentRefusal(check) ??
		sizeRefusal(check, row.translations ?? '', languagesOf(row).languages.length);
	if (refusal) throwInvalidInput(refusal.message, refusal.data);
	const content = JSON.stringify(check.blocks);
	return {
		content,
		linkedBlockIds: await linkedSavedBlocks(ctx, content),
		issues: check.issues,
		operations: edit.results,
	};
}
