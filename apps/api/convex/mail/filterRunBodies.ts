'use node';

/** Reads the long bodies a run over existing mail needs (`filterRun.ts`). */

import { v } from 'convex/values';
import { internalAction } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { getOptional } from '../lib/env';
import { logError } from '../lib/runtimeLog';
import type { BlobGet } from '../lib/sealedBlob';
import { readSealedBlobBytesStreaming } from '../lib/sealedBlobStream';
import { filterConditionsMatch, longBodyOf, withLongBody } from './filtersEval';

async function readText(
	storage: BlobGet,
	blobId: Id<'_storage'> | undefined
): Promise<string | undefined> {
	if (!blobId) return undefined;
	const bytes = await readSealedBlobBytesStreaming(storage, blobId, getOptional('INSTANCE_SECRET'));
	if (!bytes) throw new Error('body blob is missing');
	return new TextDecoder().decode(bytes);
}

/**
 * Evaluate the filter on the messages of one page whose long body decides, with
 * as much of the body as at delivery, and hand the page back to the run. One
 * message at a time, since a body can be as large as mail gets. A body that
 * cannot be read is no match, so one damaged message does not stop the run.
 */
export const readLongBodies = internalAction({
	args: {
		filterId: v.id('mailFilters'),
		page: v.object({ startedAt: v.number(), cursor: v.union(v.string(), v.null()) }),
		messageIds: v.array(v.id('mailMessages')),
	},
	handler: async (ctx, args): Promise<void> => {
		const loaded = await ctx.runQuery(internal.mail.filterRun.loadUndecided, {
			filterId: args.filterId,
			messageIds: args.messageIds,
		});
		if (!loaded) return; // The filter is gone, and its run with it.
		const matched: Id<'mailMessages'>[] = [];
		for (const { messageId, evalMessage, textBlobId, htmlBlobId } of loaded.messages) {
			try {
				const longBody = longBodyOf({
					text: await readText(ctx.storage, textBlobId),
					html: await readText(ctx.storage, htmlBlobId),
				});
				if (filterConditionsMatch(loaded, withLongBody(evalMessage, longBody)))
					matched.push(messageId);
			} catch (error) {
				logError(`[filterRun] long body of ${messageId} could not be read`, error);
			}
		}
		await ctx.runMutation(internal.mail.filterRun.runBatch, {
			filterId: args.filterId,
			longBodies: {
				...args.page,
				filterUpdatedAt: loaded.filterUpdatedAt,
				read: args.messageIds,
				matched,
			},
		});
	},
});
