/**
 * Topic reads shared by the session-gated queries in `topics.ts` and their
 * API-key `*Internal` variants, and the body of `getContactInTopicDetails`.
 * The callers own the auth decision; these only load and shape rows.
 */

import type { QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { topicListing } from './listing';
import { batchGet } from '../_utils/batchLoader';
import { getLiveContact } from '../lib/contactHelpers';

/** The contact's newest sends searched for one topic's history. */
const CONTACT_SEND_SCAN_LIMIT = 200;
/** The most history entries the contact-in-topic page shows. */
const TOPIC_HISTORY_LIMIT = 50;

// Load a single topic by ID, enriched with the descriptor's `contactCount` so
// list and get can no longer drift. Shared by the session-gated `get` and the
// API-key `getInternal` variant.
export async function getTopicImpl(ctx: QueryCtx, topicId: Id<'topics'>) {
	const topic = await ctx.db.get(topicId);
	if (!topic) return null;

	const enriched = topicListing.enrich ? await topicListing.enrich(ctx.db, topic) : {};
	return { ...topic, ...enriched } as Doc<'topics'> & { contactCount: number };
}

// Query to get topics for a specific contact
export async function getTopicsForContactImpl(ctx: QueryCtx, contactId: Id<'contacts'>) {
	const memberships = await ctx.db
		.query('contactTopics')
		.withIndex('by_contact', (q) => q.eq('contactId', contactId))
		.collect(); // bounded: one contact's topic memberships

	// Batch-load all topics at once
	const topicIds = memberships.map((membership) => membership.topicId);
	const topicsMap = await batchGet(ctx, topicIds);

	const topics = memberships.map((membership) => {
		const topic = topicsMap.get(membership.topicId);
		return topic
			? {
					...topic,
					addedAt: membership.addedAt,
				}
			: null;
	});

	// Filter out null values (topics that may have been deleted)
	return topics.filter((l): l is NonNullable<typeof l> => l !== null);
}

// The body of `getContactInTopicDetails`: the contact, its membership, its
// email history from campaigns targeting this topic, and engagement stats.
export async function loadContactInTopicDetails(
	ctx: QueryCtx,
	args: { topicId: Id<'topics'>; contactId: Id<'contacts'> }
) {
	// Fetch the topic
	const topic = await ctx.db.get(args.topicId);
	if (!topic) {
		return null;
	}

	// A soft-deleted contact keeps its email, names and membership until the
	// retention sweep; it reads as missing here as it does in contacts.get.
	const contact = await getLiveContact(ctx, args.contactId);
	if (!contact) {
		return null;
	}

	// Fetch the membership
	const membership = await ctx.db
		.query('contactTopics')
		.withIndex('by_contact_and_topic', (q) =>
			q.eq('contactId', args.contactId).eq('topicId', args.topicId)
		)
		.first();

	if (!membership) {
		return null;
	}

	// Start from what this contact was sent, newest first, not from the
	// campaigns: no index finds a topic inside the audience union, and a contact
	// has far fewer sends than the workspace has campaigns.
	const sends = await ctx.db
		.query('emailSends')
		.withIndex('by_contact', (q) => q.eq('contactId', args.contactId))
		.order('desc')
		.take(CONTACT_SEND_SCAN_LIMIT);
	const campaigns = await batchGet(
		ctx,
		sends.map((send) => send.campaignId)
	);
	const validEmailHistory = sends
		.flatMap((send) => {
			// Withdrawn with the rest of its campaign: never sent to them.
			if (send.status === 'cancelled') return [];
			const campaign = campaigns.get(send.campaignId);
			// A campaign in Recently deleted reads as missing.
			if (!campaign || campaign.deletedAt !== undefined) return [];
			if (campaign.audience?.kind !== 'topic' || campaign.audience.topicId !== args.topicId) {
				return [];
			}
			return [
				{
					campaignId: campaign._id,
					campaignName: campaign.name,
					subject: campaign.subject || '',
					status: send.status,
					sentAt: send.sentAt,
					openedAt: send.openedAt,
					clickedAt: send.clickedAt,
					openCount: send.openCount || 0,
					clickedLinks: send.clickedLinks || [],
				},
			];
		})
		.slice(0, TOPIC_HISTORY_LIMIT)
		.sort((a, b) => (b.sentAt || 0) - (a.sentAt || 0));

	// Calculate aggregate stats
	const totalSent = validEmailHistory.length;
	const totalOpened = validEmailHistory.filter((e) => e.openedAt).length;
	const totalClicked = validEmailHistory.filter((e) => e.clickedAt).length;

	// Find last engagement date (most recent open or click)
	const engagementDates = validEmailHistory
		.flatMap((e) => [e.openedAt, e.clickedAt].filter((d): d is number => d !== undefined))
		.sort((a, b) => b - a);
	const lastEngagement = engagementDates[0] || null;

	return {
		topic: {
			_id: topic._id,
			name: topic.name,
			description: topic.description,
			requireDoubleOptIn: topic.requireDoubleOptIn,
			createdAt: topic.createdAt,
		},
		contact: {
			_id: contact._id,
			email: contact.email,
			firstName: contact.firstName,
			lastName: contact.lastName,
			createdAt: contact.createdAt,
		},
		membership: {
			addedAt: membership.addedAt,
		},
		emailHistory: validEmailHistory,
		emailStats: {
			totalSent,
			totalOpened,
			totalClicked,
			openRate: totalSent > 0 ? Math.round((totalOpened / totalSent) * 100) : 0,
			clickRate: totalSent > 0 ? Math.round((totalClicked / totalSent) * 100) : 0,
			lastEngagement,
		},
	};
}
