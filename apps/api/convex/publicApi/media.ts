/**
 * What the `/api/v1/media` routes read and write (`mediaHttp.ts`), in the
 * public contract's shape. Chat attachments share the table and are never
 * shown or deleted here: their room owns who may see them.
 */

import { v } from 'convex/values';
import type { MediaAsset } from '@owlat/public-contract';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import { internalQuery } from '../_generated/server';
import { internalMutation } from '../lib/writeFence';
import { throwInvalidInput, throwInvalidState, throwNotFound } from '../_utils/errors';
import { isChatAttachment } from '../chat/attachmentAccess';
import { buildSearchableText } from '../lib/mediaLibraryPolicy';
import { paginateClientCursor } from '../lib/pagination';
import { getSingletonOrganizationId } from '../lib/sessionOrganization';
import { storedFileSize } from '../storage/uploads';
import { countAssetUsage, deleteMediaAssetWithFiles } from '../workspaces/mediaAssets';
import { API_KEY_ACTOR, isoTime as iso, spendWriteToken, type RateLimited } from './templateWrites';

function toAsset(row: Doc<'mediaAssets'>): MediaAsset {
	// The address goes into image blocks, so it is the file an email shows.
	const file = row.emailCopy ?? row;
	return {
		id: row._id,
		filename: row.filename,
		contentType: file.mimeType,
		size: file.fileSize,
		url: file.url,
		alt: row.alt || null,
		createdAt: iso(row.createdAt),
	};
}

export const listForApi = internalQuery({
	args: { limit: v.number(), cursor: v.union(v.string(), v.null()) },
	handler: async (ctx, args) => {
		const page = await paginateClientCursor(
			ctx.db.query('mediaAssets').withIndex('by_created_at').order('desc'),
			{ numItems: args.limit, cursor: args.cursor }
		);
		return {
			data: page.page.filter((row) => !isChatAttachment(row)).map(toAsset),
			pagination: {
				limit: args.limit,
				cursor: page.isDone ? null : page.continueCursor,
				isDone: page.isDone,
			},
		};
	},
});

/**
 * Add a stored image to the library. The route checked its bytes and deletes
 * the blob again when this refuses or throws.
 */
export const registerForApi = internalMutation({
	args: {
		keyId: v.id('apiKeys'),
		storageId: v.id('_storage'),
		filename: v.string(),
		mimeType: v.string(),
		alt: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<{ ok: true; asset: MediaAsset } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const organizationId = await getSingletonOrganizationId(ctx);
		if (!organizationId) throwInvalidState('This instance has no workspace yet');
		const fileSize = await storedFileSize(ctx, args.storageId);
		if (fileSize <= 0) throwInvalidInput('The image is empty', { field: 'contentBase64' });
		const url = await ctx.storage.getUrl(args.storageId);
		if (!url) throwInvalidState('Failed to resolve storage URL');

		const now = Date.now();
		const assetId = await ctx.db.insert('mediaAssets', {
			storageId: args.storageId,
			filename: args.filename,
			mimeType: args.mimeType,
			fileSize,
			url,
			...(args.alt ? { alt: args.alt } : {}),
			uploadedBy: API_KEY_ACTOR,
			searchableText: buildSearchableText(args.filename, args.alt),
			createdAt: now,
			updatedAt: now,
		});
		await ctx.db.insert('storageUploads', {
			userId: API_KEY_ACTOR,
			organizationId,
			status: 'bound',
			storageId: args.storageId,
			resourceKey: `mediaAssets:${assetId}`,
		});
		await ctx.scheduler.runAfter(0, internal.workspaces.mediaAssetScan.scanAssetBytes, {
			assetId,
			storageId: args.storageId,
		});
		const asset = await ctx.db.get(assetId);
		if (!asset) throwNotFound('Media asset');
		return { ok: true, asset: toAsset(asset) };
	},
});

export const deleteForApi = internalMutation({
	args: { keyId: v.id('apiKeys'), assetId: v.string() },
	handler: async (ctx, args): Promise<{ ok: true; id: string } | RateLimited> => {
		const token = await spendWriteToken(ctx, args.keyId);
		if (!token.ok) return token;
		const assetId = ctx.db.normalizeId('mediaAssets', args.assetId);
		const asset = assetId && (await ctx.db.get(assetId));
		if (!asset || isChatAttachment(asset)) throwNotFound('Media asset');
		const { count } = await countAssetUsage(ctx, asset._id);
		if (count > 0) {
			throwInvalidState(
				`${count} ${count === 1 ? 'place still shows' : 'places still show'} this file: an email, a saved block or the brand kit. Remove it there first.`,
				{ reason: 'media_in_use', count }
			);
		}
		await deleteMediaAssetWithFiles(ctx, asset);
		return { ok: true, id: asset._id };
	},
});
