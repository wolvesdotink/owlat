'use node';

/** Reads the headers and long bodies a run over existing mail needs (`filterRun.ts`). */

import { v } from 'convex/values';
import { internalAction } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { getOptional } from '../lib/env';
import { logError } from '../lib/runtimeLog';
import type { BlobGet } from '../lib/sealedBlob';
import { readSealedBlobBytesStreaming } from '../lib/sealedBlobStream';
import { bytesToBinaryString } from '../lib/bytes';
import { FILTER_HEADER_BYTES, headerBlockOf } from './filterHeaders';
import { filterConditionsMatch, longBodyOf, withLongBody } from './filtersEval';

async function readBlob(storage: BlobGet, blobId: Id<'_storage'>): Promise<Uint8Array> {
	const bytes = await readSealedBlobBytesStreaming(storage, blobId, getOptional('INSTANCE_SECRET'));
	if (!bytes) throw new Error('message blob is missing');
	return bytes;
}

const readText = async (storage: BlobGet, blobId: Id<'_storage'> | undefined) =>
	blobId && new TextDecoder().decode(await readBlob(storage, blobId));

/** One byte more than the filters look at, so a longer message is known to be longer. */
const readHeaders = async (storage: BlobGet, blobId: Id<'_storage'>) =>
	headerBlockOf(
		bytesToBinaryString((await readBlob(storage, blobId)).subarray(0, FILTER_HEADER_BYTES + 1))
	);

/**
 * Evaluate the filter on the messages of one page whose headers or long body
 * decide, with as much of them as at delivery, and hand the page back to the
 * run. One message at a time, since it can be as large as mail gets. One that
 * cannot be read is no match, so a damaged message does not stop the run.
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
		const isAbout = (field: 'header' | 'body') =>
			loaded.conditions.some((condition) => condition.field === field);
		const matched: Id<'mailMessages'>[] = [];
		for (const { messageId, evalMessage, rawBlobId, textBlobId, htmlBlobId } of loaded.messages) {
			try {
				let message = evalMessage;
				if (isAbout('header')) {
					message = { ...message, headerBlock: await readHeaders(ctx.storage, rawBlobId) };
				}
				if (isAbout('body')) {
					const text = await readText(ctx.storage, textBlobId);
					const html = await readText(ctx.storage, htmlBlobId);
					message = withLongBody(message, longBodyOf({ text, html }));
				}
				if (filterConditionsMatch(loaded, message)) matched.push(messageId);
			} catch (error) {
				logError(`[filterRun] ${messageId} could not be read`, error);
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
