/**
 * The two rules a mailbox can hold about one sender, both stored as mail
 * filters: "Block sender" (file to Spam) and "never goes to Spam"
 * (`neverSpam`). They contradict each other, so writing one removes the other
 * for the same sender. Where both still exist (a trusted domain with one
 * blocked address, or rules written in the filter editor), the block wins at
 * delivery (`deliveryPipeline/mailboxDecision.ts`).
 *
 * Only a filter that does nothing else is removed: one with more conditions or
 * more actions is the owner's own rule.
 *
 * The callers have checked the mailbox access.
 */

import { senderDomainOf } from '@owlat/shared/senderTrust';
import type { Doc, Id } from '../_generated/dataModel';
import type { DatabaseReader, MutationCtx } from '../_generated/server';
import { readJob } from './_jobLifecycle';

type Filter = Doc<'mailFilters'>;

/** The sender a rule names: one address, or everyone at one domain. */
export interface RuleSender {
	scope: 'address' | 'domain';
	value: string;
}

/** Whether the filter's one condition is about exactly this sender. */
function isAboutSender(filter: Filter, sender: RuleSender): boolean {
	const [condition] = filter.conditions;
	if (filter.conditions.length !== 1 || condition?.field !== 'from') return false;
	const value = (condition.value ?? '').trim().toLowerCase();
	if (sender.scope === 'address') {
		return (condition.op === 'equals' || condition.op === 'contains') && value === sender.value;
	}
	if (condition.op === 'domainIs') return senderDomainOf(value) === sender.value;
	return condition.op === 'contains' && value === `@${sender.value}`;
}

/** The filter that only keeps this sender out of Spam, enabled or not. */
export function isSenderTrustFilter(filter: Filter, sender: RuleSender): boolean {
	return (
		filter.actions.length === 1 &&
		filter.actions[0]?.type === 'neverSpam' &&
		isAboutSender(filter, sender)
	);
}

async function mailboxFilters(ctx: MutationCtx, mailboxId: Id<'mailboxes'>): Promise<Filter[]> {
	return ctx.db
		.query('mailFilters')
		.withIndex('by_mailbox_and_priority', (q) => q.eq('mailboxId', mailboxId))
		.collect(); // bounded: one mailbox's filters
}

/** Delete the filters and the run jobs that belong to them. True when any was. */
async function deleteFilters(ctx: MutationCtx, filters: Filter[]): Promise<boolean> {
	for (const filter of filters) {
		const job = await readJob(ctx, { table: 'mailFilterRunJobs', key: filter._id });
		if (job) await ctx.db.delete(job._id);
		await ctx.db.delete(filter._id);
	}
	return filters.length > 0;
}

/** Drop the rule that keeps this address out of Spam. True when there was one. */
export async function removeAddressTrust(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	address: string
): Promise<boolean> {
	const sender: RuleSender = { scope: 'address', value: address.toLowerCase() };
	const filters = await mailboxFilters(ctx, mailboxId);
	return deleteFilters(
		ctx,
		filters.filter((filter) => isSenderTrustFilter(filter, sender))
	);
}

/** Block an address: a first-priority filter that files its mail to Spam. */
export async function insertSenderBlock(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	address: string,
	spamFolderId: Id<'mailFolders'> | undefined
): Promise<{ isTrustRemoved: boolean }> {
	const isTrustRemoved = await removeAddressTrust(ctx, mailboxId, address);
	const now = Date.now();
	await ctx.db.insert('mailFilters', {
		mailboxId,
		name: `Block ${address}`,
		isEnabled: true,
		priority: 0,
		conditions: [{ field: 'from', op: 'contains', value: address }],
		actions: spamFolderId
			? [{ type: 'moveToFolder', folderId: spamFolderId }]
			: [{ type: 'delete' }],
		stopProcessing: true,
		createdAt: now,
		updatedAt: now,
	});
	return { isTrustRemoved };
}

/** The remembered "this sender is spam" category for an address, when there is one. */
export async function spamOverrideOf(
	db: DatabaseReader,
	mailboxId: Id<'mailboxes'>,
	address: string
): Promise<Doc<'mailSenderCategoryOverrides'> | null> {
	const override = await db
		.query('mailSenderCategoryOverrides')
		.withIndex('by_mailbox_and_sender', (q) =>
			q.eq('mailboxId', mailboxId).eq('senderEmail', address.toLowerCase())
		)
		.first();
	return override?.label === 'spam' ? override : null;
}

/** The blocks that go when this sender is kept out of Spam: those about exactly them. */
export function blocksReplacedByTrust(
	filters: Filter[],
	sender: RuleSender,
	spamFolderId: Id<'mailFolders'> | undefined
): Filter[] {
	return filters.filter((filter) => {
		const [action] = filter.actions;
		const isFiledToSpam = action?.type === 'moveToFolder' && action.folderId === spamFolderId;
		return filter.actions.length === 1 && isFiledToSpam && isAboutSender(filter, sender);
	});
}

/**
 * Keep a sender out of Spam: one filter with the `neverSpam` action. A block of
 * the same sender goes, and so does the category that files them as spam.
 */
export async function upsertSenderTrust(
	ctx: MutationCtx,
	mailboxId: Id<'mailboxes'>,
	sender: RuleSender,
	spamFolderId: Id<'mailFolders'> | undefined
): Promise<{ isBlockRemoved: boolean }> {
	const filters = await mailboxFilters(ctx, mailboxId);
	const blocks = blocksReplacedByTrust(filters, sender, spamFolderId);
	let isBlockRemoved = await deleteFilters(ctx, blocks);
	if (sender.scope === 'address') {
		const override = await spamOverrideOf(ctx.db, mailboxId, sender.value);
		if (override) {
			await ctx.db.delete(override._id);
			isBlockRemoved = true;
		}
	}

	const now = Date.now();
	const existing = filters.find((filter) => isSenderTrustFilter(filter, sender));
	if (existing) {
		await ctx.db.patch(existing._id, { isEnabled: true, updatedAt: now });
	} else {
		await ctx.db.insert('mailFilters', {
			mailboxId,
			name: `Never spam: ${sender.value}`,
			isEnabled: true,
			priority: Math.max(0, ...filters.map((filter) => filter.priority)) + 100,
			conditions: [
				{
					field: 'from',
					op: sender.scope === 'address' ? 'equals' : 'domainIs',
					value: sender.value,
				},
			],
			actions: [{ type: 'neverSpam' }],
			stopProcessing: false,
			createdAt: now,
			updatedAt: now,
		});
	}
	return { isBlockRemoved };
}
