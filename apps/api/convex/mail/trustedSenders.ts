/**
 * "Never send this sender to Spam" from a message: what the reader may offer
 * and say about it, and writing the rule.
 *
 * The rule is a mail filter (`senderRules.ts`), so the list and its removal are
 * `mail/filters.ts`, and the same owner access applies: in a team inbox the
 * rule weakens the spam filter for everyone. Blocking stays open to every
 * member, as it only ever hides mail.
 *
 * Not an assistant tool: a message could talk the assistant into trusting its
 * own sender.
 */

import { v } from 'convex/values';
import { trustableAddress, trustableDomain } from '@owlat/shared/senderTrust';
import { emailDomain } from '@owlat/shared/spfAlignment';
import { getOrThrow, throwForbidden, throwInvalidInput } from '../_utils/errors';
import { publicQuery } from '../lib/authedFunctions';
import type { Id } from '../_generated/dataModel';
import type { DatabaseReader } from '../_generated/server';
import { postboxMutation } from './_helpers';
import { evalMessageFromRow } from './filtersEval';
import { assertRunsTrustRules } from './filterValidation';
import { runsDeliveryRules } from './hostedDeliveryRules';
import { requireMailboxAccess } from './permissions';
import {
	blocksReplacedByTrust,
	spamOverrideOf,
	upsertSenderTrust,
	type RuleSender,
} from './senderRules';
import {
	isFiledAwayByFilters,
	matchingTrustRule,
	storedTrustHold,
	type TrustHold,
} from './senderTrust';

/** Why the viewer cannot write the rule from this message. */
type TrustRefusal =
	/** The mailbox's mail is synced from a provider, so no rule can reach it. */
	| 'connected'
	/** Only an owner may weaken the spam filter of a team inbox. */
	| 'owner'
	/** The `From:` holds no complete address to name. */
	| 'address';

/** What the reader says and offers about the sender of a message in Spam. */
export interface SenderTrustView {
	address: string;
	/** The domain, when it may be trusted as a whole. */
	domain: string | null;
	refusal: TrustRefusal | null;
	/** The address or domain a rule already names, when one matches. */
	trustedAs: string | null;
	/** A block of this sender wins over the rule. */
	isBlocked: boolean;
	/** Whether the sender stays blocked after the rule is written for each scope. */
	staysBlocked: { address: boolean; domain: boolean };
	/** What kept the message in Spam, or would keep the next one like it. */
	hold: TrustHold | null;
}

async function mailboxRules(db: DatabaseReader, mailboxId: Id<'mailboxes'>) {
	const filters = await db
		.query('mailFilters')
		.withIndex('by_mailbox_and_priority', (q) => q.eq('mailboxId', mailboxId))
		.collect(); // bounded: one mailbox's filters
	const spam = await db
		.query('mailFolders')
		.withIndex('by_mailbox_and_role', (q) => q.eq('mailboxId', mailboxId).eq('role', 'spam'))
		.first();
	return { filters, spamFolderId: spam?._id };
}

// public: soft-auth — returns null for anonymous; mailbox access is still enforced in-handler
export const forMessage = publicQuery({
	args: { messageId: v.id('mailMessages') },
	handler: async (ctx, args): Promise<SenderTrustView | null> => {
		const message = await ctx.db.get(args.messageId);
		if (!message) return null;
		const { mailboxId } = message;
		const owned = await requireMailboxAccess(ctx, mailboxId);
		if (!owned.ok) return null;
		const address = trustableAddress(message.fromAddress);
		const domain = trustableDomain(emailDomain(message.fromAddress));
		const { filters, spamFolderId } = await mailboxRules(ctx.db, mailboxId);
		const evalMessage = await evalMessageFromRow(ctx.db, message);
		const rule = matchingTrustRule(filters, evalMessage);
		const hasSpamLabel = (await spamOverrideOf(ctx.db, mailboxId, message.fromAddress)) !== null;
		const isFiledAwayWithout = (sender: RuleSender) => {
			const replaced = new Set(blocksReplacedByTrust(filters, sender, spamFolderId));
			const rest = filters.filter((filter) => !replaced.has(filter));
			return isFiledAwayByFilters(rest, evalMessage, spamFolderId);
		};
		return {
			address: message.fromAddress,
			domain,
			refusal: !runsDeliveryRules(owned.mailbox)
				? 'connected'
				: owned.role !== 'owner'
					? 'owner'
					: address === null
						? 'address'
						: null,
			trustedAs: rule?.conditions.find((condition) => condition.field === 'from')?.value ?? null,
			isBlocked: hasSpamLabel || isFiledAwayByFilters(filters, evalMessage, spamFolderId),
			staysBlocked: {
				// The spam label is about one address, and only that rule clears it.
				address: address !== null && isFiledAwayWithout({ scope: 'address', value: address }),
				domain:
					hasSpamLabel ||
					(domain !== null && isFiledAwayWithout({ scope: 'domain', value: domain })),
			},
			hold: await storedTrustHold(ctx.db, message),
		};
	},
});

/**
 * Never send the sender of this message to Spam again: the address, or everyone
 * at its domain. A block of exactly that sender is removed. Another filter may
 * still file them away, and it wins, so the answer says both. The message itself
 * stays where it is; "Not spam" moves it.
 */
export const add = postboxMutation({
	args: {
		messageId: v.id('mailMessages'),
		scope: v.union(v.literal('address'), v.literal('domain')),
	},
	handler: async (
		ctx,
		args
	): Promise<{ sender: string; isBlockRemoved: boolean; isStillBlocked: boolean }> => {
		const message = await getOrThrow(ctx, args.messageId, 'Message');
		const { mailboxId } = message;
		const owned = await requireMailboxAccess(ctx, mailboxId, 'owner');
		if (!owned.ok) throwForbidden('Mailbox not accessible');
		assertRunsTrustRules(owned.mailbox);
		const value =
			args.scope === 'address'
				? trustableAddress(message.fromAddress)
				: trustableDomain(emailDomain(message.fromAddress));
		if (!value) throwInvalidInput('This sender cannot be trusted this way');
		const { spamFolderId } = await mailboxRules(ctx.db, mailboxId);
		const { isBlockRemoved } = await upsertSenderTrust(
			ctx,
			mailboxId,
			{ scope: args.scope, value },
			spamFolderId
		);
		const { filters } = await mailboxRules(ctx.db, mailboxId);
		const evalMessage = await evalMessageFromRow(ctx.db, message);
		const isStillBlocked =
			isFiledAwayByFilters(filters, evalMessage, spamFolderId) ||
			(await spamOverrideOf(ctx.db, mailboxId, message.fromAddress)) !== null;
		return { sender: value, isBlockRemoved, isStillBlocked };
	},
});
