/**
 * Audience definition (module): the Topic, or the Segment filters, that say who
 * a Campaign is sent to, and whether they are still there.
 *
 * A contact who leaves (an unsubscribe, a deletion, a removed membership) is
 * simply not in the audience any more. A definition that is gone is different:
 * every waiting recipient disappears at once, or, with a "not in this topic"
 * filter, people who were left out on purpose come in. So a lost definition is
 * never read as an empty audience: the pre-flight refuses it and the walk stops
 * and says so. `campaigns/inUse.ts` keeps it from being deleted under a
 * campaign in the first place.
 */

import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import type { StoredAudience } from './audience';
import { logWarn } from '../lib/runtimeLog';
import {
	conditionReferences,
	parseSegmentFilters,
	type ConditionReferences,
	type ParsedSegmentFilters,
} from '../conditions';

type Ctx = QueryCtx | MutationCtx;
type SegmentAudience = Extract<StoredAudience, { kind: 'segment' }>;

/** Why nobody can say who the audience is. */
export type AudienceLoss = 'topicDeleted' | 'segmentDeleted' | 'segmentBroken';

export type AudienceDefinition =
	| { readonly kind: 'topic'; readonly topic: Doc<'topics'> }
	| { readonly kind: 'segment'; readonly filters: ParsedSegmentFilters }
	| { readonly kind: 'lost'; readonly loss: AudienceLoss };

/** The filters a segment audience resolves: the send's own copy, else the live Segment's. */
async function segmentFilters(ctx: Ctx, audience: SegmentAudience) {
	return audience.frozenFilters ?? (await ctx.db.get(audience.segmentId))?.filters ?? null;
}

/** The audience's definition, or why it is lost. */
export async function loadAudienceDefinition(
	ctx: Ctx,
	audience: StoredAudience
): Promise<AudienceDefinition> {
	if (audience.kind === 'topic') {
		const topic = await ctx.db.get(audience.topicId);
		return topic ? { kind: 'topic', topic } : { kind: 'lost', loss: 'topicDeleted' };
	}
	const stored = await segmentFilters(ctx, audience);
	if (!stored) return { kind: 'lost', loss: 'segmentDeleted' };
	let filters: ParsedSegmentFilters;
	try {
		filters = parseSegmentFilters(stored);
	} catch (err) {
		// Conditions are validated when they are stored, so this is corrupt data.
		logWarn('audienceDefinition: segment filters failed to parse', err);
		return { kind: 'lost', loss: 'segmentBroken' };
	}
	return (await hasMissingReference(ctx, conditionReferences(filters.conditions)))
		? { kind: 'lost', loss: 'segmentBroken' }
		: { kind: 'segment', filters };
}

/** Whether a condition names a Topic or contact property that no longer exists. */
async function hasMissingReference(
	ctx: Ctx,
	{ topicIds, propertyKeys }: ConditionReferences
): Promise<boolean> {
	for (const topicId of topicIds) {
		const id = ctx.db.normalizeId('topics', topicId);
		if (!id || !(await ctx.db.get(id))) return true;
	}
	for (const key of propertyKeys) {
		const property = await ctx.db
			.query('contactProperties')
			.withIndex('by_key', (q) => q.eq('key', key))
			.first();
		// A property being deleted matches like one already gone.
		if (!property || property.deletionRequestedAt !== undefined) return true;
	}
	return false;
}

/** What a segment audience's filters name; nothing for filters that cannot be read. */
async function segmentReferences(
	ctx: Ctx,
	audience: SegmentAudience
): Promise<ConditionReferences | null> {
	const stored = await segmentFilters(ctx, audience);
	if (!stored) return null;
	try {
		return conditionReferences(parseSegmentFilters(stored).conditions);
	} catch {
		return null;
	}
}

/** Whether deleting the Topic would change who the audience is. */
export async function audienceNeedsTopic(
	ctx: Ctx,
	audience: StoredAudience | undefined,
	topicId: Id<'topics'>
): Promise<boolean> {
	if (audience === undefined) return false;
	if (audience.kind === 'topic') return audience.topicId === topicId;
	return (await segmentReferences(ctx, audience))?.topicIds.has(topicId) === true;
}

/** Whether deleting the contact property would change who the audience is. */
export async function audienceNeedsProperty(
	ctx: Ctx,
	audience: StoredAudience | undefined,
	key: string
): Promise<boolean> {
	if (audience?.kind !== 'segment') return false;
	return (await segmentReferences(ctx, audience))?.propertyKeys.has(key) === true;
}

/** Whether the audience still reads the live Segment, not the send's own copy of its filters. */
export function audienceNeedsSegment(
	audience: StoredAudience | undefined,
	segmentId: Id<'segments'>
): boolean {
	return (
		audience?.kind === 'segment' &&
		audience.segmentId === segmentId &&
		audience.frozenFilters === undefined
	);
}
