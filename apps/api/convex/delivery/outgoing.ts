/**
 * Every outgoing email in one place, for the "Outgoing mail" page: what has not
 * left yet and why, what failed, and what bounced, across campaigns, the
 * transactional API, automations and Team inbox replies.
 *
 * Owner/admin only: the rows span every campaign and the Team inbox. They carry
 * display fields alone. The data variables of a transactional Send can hold reset
 * tokens and never leave through here.
 */

import { paginationOptsValidator } from 'convex/server';
import { v } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { adminQuery } from '../lib/authedFunctions';
import { campaignSendStatusValidator } from '../lib/literalValidators';
import { paginateClientCursor } from '../lib/pagination';
import { getLive } from '../lib/softDelete';
import { SEND_LIST_PAGE_BYTES } from '../transactional/sendList';
import { sendStageOf, type SendStage } from './sendStage';

/** Which send table a page reads: one index range of one table per page. */
const sourceValidator = v.union(v.literal('campaign'), v.literal('single'));

export type OutgoingKind = 'campaign' | Exclude<Doc<'transactionalSends'>['kind'], 'test'>;

/** The page that shows more about a Send. Null when what it belongs to is gone. */
export type OutgoingTarget =
	| { readonly kind: 'campaign'; readonly campaignId: string }
	| { readonly kind: 'transactional'; readonly transactionalEmailId: string }
	| { readonly kind: 'automation'; readonly automationId: string }
	| { readonly kind: 'inbox'; readonly threadId: string };

export interface OutgoingRow {
	readonly id: string;
	readonly kind: OutgoingKind;
	readonly recipient: string;
	readonly subject: string | null;
	readonly status: Doc<'emailSends'>['status'];
	readonly state: SendStage;
	readonly queuedAt: number;
	readonly errorCode: string | null;
	readonly bounceType: 'hard' | 'soft' | null;
	readonly target: OutgoingTarget | null;
}

/** Read each document a page's rows share once. */
function cached<K, V>(load: (key: K) => Promise<V>): (key: K) => Promise<V> {
	const seen = new Map<K, Promise<V>>();
	return (key) => {
		const known = seen.get(key);
		if (known) return known;
		const loading = load(key);
		seen.set(key, loading);
		return loading;
	};
}

async function campaignRows(ctx: QueryCtx, sends: Doc<'emailSends'>[]): Promise<OutgoingRow[]> {
	const campaignOf = cached((id: Doc<'campaigns'>['_id']) => getLive(ctx, id));
	return await Promise.all(
		sends.map(async (send) => {
			const campaign = await campaignOf(send.campaignId);
			return {
				id: send._id,
				kind: 'campaign' as const,
				recipient: send.contactEmail,
				subject: send.personalizedSubject ?? campaign?.subject ?? null,
				status: send.status,
				state: sendStageOf(send),
				queuedAt: send.queuedAt,
				errorCode: send.errorCode ?? null,
				bounceType: send.bounceType ?? null,
				target: campaign ? { kind: 'campaign' as const, campaignId: campaign._id } : null,
			};
		})
	);
}

async function singleTarget(
	ctx: QueryCtx,
	send: Doc<'transactionalSends'>
): Promise<OutgoingTarget | null> {
	if (send.transactionalEmailId) {
		return { kind: 'transactional', transactionalEmailId: send.transactionalEmailId };
	}
	if (send.automationId) {
		const automation = await getLive(ctx, send.automationId);
		return automation ? { kind: 'automation', automationId: automation._id } : null;
	}
	if (send.followUpId) {
		const followUp = await ctx.db.get(send.followUpId);
		return followUp ? { kind: 'inbox', threadId: followUp.threadId } : null;
	}
	if (send.inboundMessageId) {
		const message = await ctx.db.get(send.inboundMessageId);
		return message?.threadId ? { kind: 'inbox', threadId: message.threadId } : null;
	}
	return null;
}

async function singleRows(
	ctx: QueryCtx,
	sends: Doc<'transactionalSends'>[]
): Promise<OutgoingRow[]> {
	const templateOf = cached((id: Doc<'transactionalEmails'>['_id']) => ctx.db.get(id));
	const rows = await Promise.all(
		sends.map(async (send): Promise<OutgoingRow | null> => {
			// A preview is a member's own test, not mail that went out.
			if (send.kind === 'test') return null;
			const template = send.transactionalEmailId
				? await templateOf(send.transactionalEmailId)
				: null;
			return {
				id: send._id,
				kind: send.kind,
				recipient: send.email,
				subject: send.subject ?? template?.subject ?? null,
				status: send.status,
				state: sendStageOf(send),
				queuedAt: send.queuedAt ?? send._creationTime,
				errorCode: send.errorCode ?? null,
				bounceType: send.bounceType ?? null,
				target: send.transactionalEmailId && !template ? null : await singleTarget(ctx, send),
			};
		})
	);
	return rows.filter((row) => row !== null);
}

/** One page of outgoing mail, newest first. Previews are left out after the read. */
export const listOutgoing = adminQuery({
	args: {
		source: sourceValidator,
		status: v.optional(campaignSendStatusValidator),
		paginationOpts: paginationOptsValidator,
	},
	handler: async (ctx, args) => {
		const { source, status } = args;
		const opts = { ...args.paginationOpts, maximumBytesRead: SEND_LIST_PAGE_BYTES };
		if (source === 'campaign') {
			const sends = ctx.db.query('emailSends');
			const range = status
				? sends.withIndex('by_deleted_at_and_status', (q) =>
						q.eq('deletedAt', undefined).eq('status', status)
					)
				: sends.withIndex('by_deleted_at', (q) => q.eq('deletedAt', undefined));
			const page = await paginateClientCursor(range.order('desc'), opts);
			return { ...page, page: await campaignRows(ctx, page.page) };
		}
		// Only a campaign Send can be cancelled, so this status names no row here.
		if (status === 'cancelled') return { page: [], isDone: true, continueCursor: '' };
		const sends = ctx.db.query('transactionalSends');
		const range = status
			? sends.withIndex('by_deleted_at_and_status', (q) =>
					q.eq('deletedAt', undefined).eq('status', status)
				)
			: sends.withIndex('by_deleted_at', (q) => q.eq('deletedAt', undefined));
		const page = await paginateClientCursor(range.order('desc'), opts);
		return { ...page, page: await singleRows(ctx, page.page) };
	},
});

/** Counting stops here; the page then says "99+". */
export const OUTGOING_COUNT_CAP = 100;
/** Rows one count reads at most. Previews are read and not counted. */
export const OUTGOING_SCAN_CAP = 500;
/** A queued Send can carry 100,000 bytes of variables, so a count stops on bytes too. */
const COUNT_BYTES_CAP = 2 * 1024 * 1024;

async function countUpToCap(
	rows: AsyncIterable<Doc<'emailSends'> | Doc<'transactionalSends'>>
): Promise<{ count: number; isCapped: boolean }> {
	let count = 0;
	let bytes = 0;
	let scanned = 0;
	for await (const row of rows) {
		scanned += 1;
		if ('dataVariables' in row) bytes += JSON.stringify(row.dataVariables ?? null).length;
		const isPreview = 'kind' in row && row.kind === 'test';
		if (!isPreview) {
			if (count === OUTGOING_COUNT_CAP - 1) return { count, isCapped: true };
			count += 1;
		}
		if (scanned === OUTGOING_SCAN_CAP || bytes > COUNT_BYTES_CAP) return { count, isCapped: true };
	}
	return { count, isCapped: false };
}

/** How many emails of one source stand in the states a person acts on. */
export const outgoingSummary = adminQuery({
	args: { source: sourceValidator },
	handler: async (ctx, args) => {
		const count = (status: 'queued' | 'failed' | 'bounced') =>
			countUpToCap(
				args.source === 'campaign'
					? ctx.db
							.query('emailSends')
							.withIndex('by_deleted_at_and_status', (q) =>
								q.eq('deletedAt', undefined).eq('status', status)
							)
							.order('desc')
					: ctx.db
							.query('transactionalSends')
							.withIndex('by_deleted_at_and_status', (q) =>
								q.eq('deletedAt', undefined).eq('status', status)
							)
							.order('desc')
			);
		const [queued, failed, bounced] = await Promise.all([
			count('queued'),
			count('failed'),
			count('bounced'),
		]);
		return { queued, failed, bounced };
	},
});
