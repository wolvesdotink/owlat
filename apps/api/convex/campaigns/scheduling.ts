import { v } from 'convex/values';
import { campaignsMutation } from './_helpers';
import { internal } from '../_generated/api';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { throwInvalidInput, throwInvalidState } from '../_utils/errors';
import { preflightErrorData, validateReadyToSend } from './preflight';
import { seedDefaultSenderIfNeeded } from './senders';
import { assertTransitioned } from './lifecycle';
import { recordAuditLog } from '../lib/auditLog';
import type { MutationCtx } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import {
	sendTimeOptimizationValidator,
	type SendTimeOptimizationSettings,
} from '../lib/validators/sendTime';
import { sendTimeSettingsError } from './sendTimeOptimization';
import { getLiveOrThrow } from '../lib/softDelete';
import { scheduleCampaignReminder } from '../marketing/noticeEvents';

/**
 * The pre-flight every path that puts a campaign on the clock runs: `schedule`
 * (draft to scheduled) and `reschedule` (a new start for a scheduled one).
 * Capacity is judged against the start time because warming caps grow, so a
 * new start has to be judged again: pulling a campaign that fit a week out
 * forward to tomorrow can overrun what the IPs can send before the MTA queue
 * expires the tail. The same run re-checks the sender allow-list, domain
 * verification and "scheduled in the past".
 *
 * The fire-time re-check (`validateReadyToSendQuery`) stays separate and skips
 * capacity on purpose: nobody is there to act on a refusal at fire time.
 */
async function assertSchedulable(
	ctx: MutationCtx,
	campaign: Doc<'campaigns'>,
	scheduledAt: number,
	sendOverDays: boolean | undefined
): Promise<void> {
	// Bootstrap the curated list from the org default before pre-flight so an
	// upgraded deployment (empty list, toggle off) can still schedule from its
	// own default address instead of failing `sender_not_allowed`.
	await seedDefaultSenderIfNeeded(ctx);

	const preflight = await validateReadyToSend(ctx, campaign, {
		scheduledAt,
		acceptMultiDayPlan: sendOverDays === true,
	});
	if (!preflight.ok) {
		// Carry the structured refusal (and, for a capacity refusal, the
		// multi-day plan) so the client can offer "send over N days", which
		// repeats the call with `sendOverDays`.
		throwInvalidState(preflight.message, preflightErrorData(preflight));
	}
}

/**
 * Refuse a send-time optimization choice the send could not honour: settings
 * out of bounds, combined with "send at recipient's local time" (the two are
 * alternative ways to pick the hour), or on an A/B test (spreading the cohort
 * over a day would skew the verdict).
 */
function assertSendTimeOptimizationAllowed(
	campaign: Doc<'campaigns'>,
	settings: SendTimeOptimizationSettings | undefined,
	useRecipientTimezone: boolean | undefined
): void {
	if (!settings) return;
	const error = sendTimeSettingsError(settings);
	if (error) throwInvalidInput(error);
	if (useRecipientTimezone === true) {
		throwInvalidInput(
			"Optimized per contact cannot be combined with sending at the recipient's local time"
		);
	}
	if (campaign.isABTest === true) {
		throwInvalidState('Optimized per contact is not available for A/B tests');
	}
}

// `null` turns optimization off on reschedule; omitted leaves it as stored.
const sendTimeOptimizationArg = v.optional(v.union(v.null(), sendTimeOptimizationValidator));

// The answer to a capacity refusal: send the campaign over as many days as the
// warm-up needs. Not stored, because a later reschedule meets another capacity
// and has to ask again.
const sendOverDaysArg = v.optional(v.boolean());

interface SchedulingOptions {
	useRecipientTimezone?: boolean;
	scheduledHour?: number;
	scheduledMinute?: number;
}

/**
 * The recipient-timezone controls `schedule` and `reschedule` both accept, with
 * the omitted ones left out so a write does not clear a stored value.
 */
function pickSchedulingOptions(args: SchedulingOptions): SchedulingOptions {
	return {
		...(args.useRecipientTimezone !== undefined
			? { useRecipientTimezone: args.useRecipientTimezone }
			: {}),
		...(args.scheduledHour !== undefined ? { scheduledHour: args.scheduledHour } : {}),
		...(args.scheduledMinute !== undefined ? { scheduledMinute: args.scheduledMinute } : {}),
	};
}

// Mutation to cancel a scheduled campaign
export const cancel = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:schedule'),
			'You do not have permission to cancel campaigns'
		);

		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		if (campaign.status !== 'scheduled') {
			throwInvalidState('Only scheduled campaigns can be cancelled');
		}

		const outcome = await ctx.runMutation(internal.campaigns.lifecycle.transition, {
			campaignId: args.campaignId,
			input: { to: 'cancelled', at: Date.now() },
			userId: session.userId,
		});

		assertTransitioned(outcome, 'cancel');

		return args.campaignId;
	},
});

// Mutation to reschedule a campaign to a different time
export const reschedule = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		scheduledAt: v.number(),
		// Same recipient-timezone staggering controls as the draft `schedule`
		// path, so editing a scheduled campaign can turn local-time delivery
		// on/off and change the target local hour (not just the start instant).
		// Omitted args leave the stored values untouched.
		useRecipientTimezone: v.optional(v.boolean()),
		scheduledHour: v.optional(v.number()),
		scheduledMinute: v.optional(v.number()),
		sendTimeOptimization: sendTimeOptimizationArg,
		sendOverDays: sendOverDaysArg,
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:schedule'),
			'You do not have permission to reschedule campaigns'
		);

		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		if (campaign.status !== 'scheduled') {
			throwInvalidState('Only scheduled campaigns can be rescheduled');
		}

		// Judged on the state after this write: an omitted arg keeps the stored value.
		const sendTimeOptimization =
			args.sendTimeOptimization === undefined
				? campaign.sendTimeOptimization
				: (args.sendTimeOptimization ?? undefined);
		assertSendTimeOptimizationAllowed(
			campaign,
			sendTimeOptimization,
			args.useRecipientTimezone ?? campaign.useRecipientTimezone
		);

		// The same pre-flight as `schedule`, anchored at the new start: capacity,
		// sender allow-list, domain verification and the future-time check.
		await assertSchedulable(ctx, campaign, args.scheduledAt, args.sendOverDays);

		// Reschedule is a "stay in scheduled, replace scheduledAt" operation, not a
		// status transition. We don't cancel the original hop; instead
		// startCampaignSend re-checks scheduledAt at fire time and skips while the
		// campaign isn't due yet (scheduledAt > now), so the stale original hop is a
		// harmless no-op and the new hop sends on time.
		await ctx.db.patch(args.campaignId, {
			scheduledAt: args.scheduledAt,
			...pickSchedulingOptions(args),
			...(args.sendTimeOptimization !== undefined ? { sendTimeOptimization } : {}),
			// A wait the start gate recorded was for the old start.
			...(campaign.startHold ? { startHold: undefined } : {}),
			updatedAt: Date.now(),
		});

		// Audit the send-time change — reschedule replaces scheduledAt without a
		// status transition, so the lifecycle audit wouldn't otherwise fire.
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'campaign.scheduled',
			resource: 'campaign',
			resourceId: args.campaignId,
			details: {
				scheduledAt: args.scheduledAt,
				rescheduled: true,
				sendTimeOptimized: sendTimeOptimization !== undefined,
			},
		});

		const now = Date.now();
		const delayMs = args.scheduledAt - now;
		await ctx.scheduler.runAfter(delayMs, internal.campaigns.send.startCampaignSend, {
			campaignId: args.campaignId,
		});
		// The reminder for the old start goes stale on its own (the fan-out
		// compares starts); this one is for the new start.
		await scheduleCampaignReminder(ctx, args.campaignId, args.scheduledAt, now);

		return args.campaignId;
	},
});

// Mutation to unschedule a campaign (convert back to draft for editing)
export const unschedule = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'campaigns:schedule'),
			'You do not have permission to unschedule campaigns'
		);

		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		if (campaign.status !== 'scheduled') {
			throwInvalidState('Only scheduled campaigns can be unscheduled');
		}

		const outcome = await ctx.runMutation(internal.campaigns.lifecycle.transition, {
			campaignId: args.campaignId,
			input: { to: 'draft', at: Date.now() },
			userId: session.userId,
		});

		assertTransitioned(outcome, 'unschedule');

		return args.campaignId;
	},
});

// Schedule a campaign using session-based context.
export const schedule = campaignsMutation({
	args: {
		campaignId: v.id('campaigns'),
		scheduledAt: v.number(),
		useRecipientTimezone: v.optional(v.boolean()),
		scheduledHour: v.optional(v.number()),
		scheduledMinute: v.optional(v.number()),
		sendTimeOptimization: sendTimeOptimizationArg,
		sendOverDays: sendOverDaysArg,
	},
	handler: async (ctx, args, session) => {
		// Deliberately NOT requireDraftCampaign: scheduling is gated on the
		// distinct campaigns:schedule permission, while the guard hard-codes
		// campaigns:manage. Same shape, different authz decision.
		requirePermission(
			hasPermission(session.role, 'campaigns:schedule'),
			'You do not have permission to schedule campaigns'
		);

		const campaign = await getLiveOrThrow(ctx, args.campaignId, 'Campaign');

		if (campaign.status !== 'draft') {
			throwInvalidState('Only draft campaigns can be scheduled');
		}

		const sendTimeOptimization = args.sendTimeOptimization ?? undefined;
		assertSendTimeOptimizationAllowed(campaign, sendTimeOptimization, args.useRecipientTimezone);

		await assertSchedulable(ctx, campaign, args.scheduledAt, args.sendOverDays);

		const outcome = await ctx.runMutation(internal.campaigns.lifecycle.transition, {
			campaignId: args.campaignId,
			input: {
				to: 'scheduled',
				at: Date.now(),
				scheduledAt: args.scheduledAt,
				...pickSchedulingOptions(args),
				...(sendTimeOptimization ? { sendTimeOptimization } : {}),
			},
			userId: session.userId,
		});

		assertTransitioned(outcome, 'schedule');

		return args.campaignId;
	},
});
