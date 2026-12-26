import type { Id } from '../../_generated/dataModel';
import type { DatabaseReader } from '../../_generated/server';
import type { ConditionTypeModule, TopicMembershipCondition } from '../types';

interface TopicMembershipLookup {
	/** Map of topicId → set of contactIds in the topic. */
	membersByTopic: Map<string, Set<string>>;
}

const VALID_OPERATORS = new Set(['equals', 'not_equals']);

/**
 * The distinct topics a condition set reads. ONE definition, because
 * `lookupReadsPerContact` is the multiplier the audience-scan document budget
 * is charged with: if it ever drifted from what `preloadLookupForContacts`
 * actually reads, the "bounded" scan would silently overrun the Convex
 * per-execution read limit.
 */
export function distinctTopicIds(conditions: readonly TopicMembershipCondition[]): Set<string> {
	const topicIds = new Set<string>();
	for (const c of conditions) topicIds.add(c.topicId as string);
	return topicIds;
}

/**
 * The topics among `topicIds` that still exist. A deleted topic has no members,
 * also while its membership rows are still being deleted.
 */
async function existingTopicIds(
	db: DatabaseReader,
	topicIds: ReadonlySet<string>
): Promise<Id<'topics'>[]> {
	const topics = await Promise.all(
		[...topicIds].map((topicId) => {
			const id = db.normalizeId('topics', topicId);
			return id === null ? null : db.get(id);
		})
	);
	return topics.flatMap((topic) => (topic === null ? [] : [topic._id]));
}

export const topicMembershipConditionModule: ConditionTypeModule<
	'topic_membership',
	TopicMembershipLookup
> = {
	kind: 'topic_membership',
	parseCondition(raw) {
		if (!raw || typeof raw !== 'object') {
			throw new Error('topic_membership: condition must be an object');
		}
		const r = raw as Record<string, unknown>;
		if (r['kind'] !== 'topic_membership') {
			throw new Error('topic_membership: kind must be "topic_membership"');
		}
		if (typeof r['topicId'] !== 'string' || r['topicId'].length === 0) {
			throw new Error('topic_membership: topicId must be a non-empty string');
		}
		if (typeof r['operator'] !== 'string' || !VALID_OPERATORS.has(r['operator'])) {
			throw new Error(`topic_membership: invalid operator "${r['operator'] as string}"`);
		}
		return {
			kind: 'topic_membership',
			topicId: r['topicId'] as string,
			operator: r['operator'] as TopicMembershipCondition['operator'],
		};
	},
	async preloadLookup(ctx, conditions) {
		const lookup: TopicMembershipLookup = { membersByTopic: new Map() };

		for (const topicId of await existingTopicIds(ctx.db, distinctTopicIds(conditions))) {
			const memberships = await ctx.db
				.query('contactTopics')
				.withIndex('by_topic', (q) => q.eq('topicId', topicId))
				.collect();
			lookup.membersByTopic.set(topicId, new Set(memberships.map((m) => m.contactId as string)));
		}

		return lookup;
	},
	async preloadLookupForContacts(ctx, conditions, contacts) {
		const lookup: TopicMembershipLookup = { membersByTopic: new Map() };

		const topicIds = await existingTopicIds(ctx.db, distinctTopicIds(conditions));
		for (const topicId of topicIds) lookup.membersByTopic.set(topicId, new Set());

		// Point-read each (contact, topic) membership via the by_contact_and_topic
		// index — reads scale with `contacts.length × topics`, never the whole
		// topic membership junction. Only members of the given contacts land in the
		// set; non-members are absent, which `evaluate` reads as "not a member". The
		// point reads are independent, so they are issued together.
		const memberships = await Promise.all(
			contacts.flatMap((contact) =>
				topicIds.map((topicId) =>
					ctx.db
						.query('contactTopics')
						.withIndex('by_contact_and_topic', (q) =>
							q.eq('contactId', contact._id).eq('topicId', topicId)
						)
						.unique()
				)
			)
		);
		for (const membership of memberships) {
			if (membership) {
				lookup.membersByTopic
					.get(membership.topicId as string)
					?.add(membership.contactId as string);
			}
		}

		return lookup;
	},
	lookupReadsPerContact(conditions) {
		// One `by_contact_and_topic` point read per (contact × distinct topic).
		return distinctTopicIds(conditions).size;
	},
	lookupReadsPerBatch(conditions) {
		// One get per distinct topic, to leave out the deleted ones.
		return distinctTopicIds(conditions).size;
	},
	evaluate(condition, contact, lookup) {
		const members = lookup.membersByTopic.get(condition.topicId as string);
		const isMember = members ? members.has(contact._id as string) : false;
		return condition.operator === 'equals' ? isMember : !isMember;
	},
};
