import { defineTable } from 'convex/server';
import { v } from 'convex/values';

/**
 * Topic tables — content categories for subscriber preferences + contact membership.
 *
 * DOI status lives on the `contacts` table, not here.
 *
 * Spread into `defineSchema()` from schema.ts via `...topicTables`.
 */
export const topicTables = {
	// Topics - content categories for subscriber preferences (e.g., "Product Updates", "Promotions")
	topics: defineTable({
		name: v.string(),
		description: v.optional(v.string()),
		displayOrder: v.optional(v.number()), // For preference center ordering
		isDefault: v.optional(v.boolean()), // Auto-subscribe new contacts
		requireDoubleOptIn: v.optional(v.boolean()),
		cachedMemberCount: v.optional(v.number()),
		// Last time cachedMemberCount was recomputed; parity with segments.cachedCountUpdatedAt.
		cachedCountUpdatedAt: v.optional(v.number()),
		// Marks rows inserted by /seed/demo so they can be wiped on reset.
		// Values: 'demo' (seeded) | 'dev-forced' (created via dev shortcut).
		seedTag: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.optional(v.number()),
	}),

	// Contact Topics - junction table for many-to-many relation.
	// A deleted topic's rows go in pages after the topic itself
	// (`topics/deletion.ts`), so a row counts as a membership only while its
	// topic exists.
	// DOI is tracked at the contact level (contacts.doiStatus), not here
	contactTopics: defineTable({
		contactId: v.id('contacts'),
		topicId: v.id('topics'),
		addedAt: v.number(),
		seedTag: v.optional(v.string()),
		// Set when a form forced double-opt-in on a topic that does NOT itself
		// require DOI, so the confirm-time fanout (which otherwise keys off
		// topic.requireDoubleOptIn) still fires this membership's topic_subscribed
		// trigger + topic_confirmed activity. Cleared once that fanout runs.
		pendingDoiConfirmation: v.optional(v.boolean()),
		// Set when an undo of a bulk remove put this row back: the id of the
		// membership it replaces (the first one, across repeated remove/undo
		// cycles). An earlier bulk add's undo receipt names that id, and must
		// still find this row; a fresh re-add carries no such id and is spared.
		restoredFrom: v.optional(v.id('contactTopics')),
	})
		.index('by_contact', ['contactId'])
		.index('by_topic', ['topicId'])
		.index('by_contact_and_topic', ['contactId', 'topicId']),

	// One per deleted topic whose memberships did not fit in the deleting
	// transaction. Deleted after the last of them (`topics/deletion.ts`).
	topicDeletionJobs: defineTable({
		// The id of a topic that no longer exists.
		topicId: v.id('topics'),
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_updated_at', ['updatedAt']),
};
