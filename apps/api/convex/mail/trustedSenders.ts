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
import { postboxMutation } from './_helpers';
import { evalMessageFromRow } from './filtersEval';
import { assertRunsTrustRules } from './filterValidation';
import { runsDeliveryRules } from './hostedDeliveryRules';
import { requireMailboxAccess } from './permissions';
import { spamOverrideOf, upsertSenderTrust, type RuleSender } from './senderRules';
import {
	isFiledAwayByFilters,
	matchingTrustRule,
	storedTrustHold,
	type TrustHold,
} from './senderTrust';

/** What the reader says and offers about the sender of a message in Spam. */
export interface SenderTrustView {
	address: string;
	/** The domain, when it may be trusted as a whole. */
	domain: string | null;
	/** The viewer may write the rule, and the mailbox runs it. */
	canTrust: boolean;
	/** The mailbox's mail is synced from a provider, so no rule can reach it. */
	isConnected: boolean;
	/** The address or domain a rule already names, when one matches. */
	trustedAs: string | null;
	/** A block of this sender wins over the rule. */
	isBlocked: boolean;
	/** What kept the message in Spam, or would keep the next one like it. */
	hold: TrustHold | null;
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
		const isConnected = !runsDeliveryRules(owned.mailbox);
		const filters = await ctx.db
			.query('mailFilters')
			.withIndex('by_mailbox_and_priority', (q) => q.eq('mailboxId', mailboxId))
			.collect(); // bounded: one mailbox's filters
		const spam = await ctx.db
			.query('mailFolders')
			.withIndex('by_mailbox_and_role', (q) => q.eq('mailboxId', mailboxId).eq('role', 'spam'))
			.first();
		const evalMessage = await evalMessageFromRow(ctx.db, message);
		const rule = matchingTrustRule(filters, evalMessage);
		return {
			address: message.fromAddress,
			domain: trustableDomain(emailDomain(message.fromAddress)),
			canTrust: owned.role === 'owner' && !isConnected && address !== null,
			isConnected,
			trustedAs: rule?.conditions.find((condition) => condition.field === 'from')?.value ?? null,
			isBlocked:
				isFiledAwayByFilters(filters, evalMessage, spam?._id) ||
				(await spamOverrideOf(ctx.db, mailboxId, message.fromAddress)) !== null,
			hold: await storedTrustHold(ctx.db, message),
		};
	},
});

/**
 * Never send the sender of this message to Spam again: the address, or everyone
 * at its domain. A block of the same sender is removed, and the answer says so.
 * The message itself stays where it is; "Not spam" moves it.
 */
export const add = postboxMutation({
	args: {
		messageId: v.id('mailMessages'),
		scope: v.union(v.literal('address'), v.literal('domain')),
	},
	handler: async (ctx, args): Promise<{ sender: string; isBlockRemoved: boolean }> => {
		const message = await getOrThrow(ctx, args.messageId, 'Message');
		const owned = await requireMailboxAccess(ctx, message.mailboxId, 'owner');
		if (!owned.ok) throwForbidden('Mailbox not accessible');
		assertRunsTrustRules(owned.mailbox);
		const value =
			args.scope === 'address'
				? trustableAddress(message.fromAddress)
				: trustableDomain(emailDomain(message.fromAddress));
		if (!value) throwInvalidInput('This sender cannot be trusted this way');
		const sender: RuleSender = { scope: args.scope, value };
		const { isBlockRemoved } = await upsertSenderTrust(ctx, message.mailboxId, sender);
		return { sender: value, isBlockRemoved };
	},
});
