import type { Id } from '../../_generated/dataModel';
import { internal } from '../../_generated/api';
import type { MutationCtx } from '../../_generated/server';
import { logWarn } from '../../lib/runtimeLog';
import { scheduleFanout, type FanoutSpec } from '../../webhooks/scheduleFanout';
import {
	recordContactActivity,
	type MetadataFor,
	type RecordContactActivityArgs,
} from '../../contactActivities/writer';
import type { ContactActivityType } from '../../contactActivities/catalog';
import { bumpSendDailyStat } from '../../lib/sendDailyStats';
import { bumpCampaignStats } from '../../campaigns/statShards';
import { recordPauseFeedback } from '../../campaigns/pauseGuard';
import { normalizeEmail } from '../../lib/inputGuards';
import { isMarketingOnlyBlockReason } from '../suppressionMirror';
import { scheduleSuppressionMirror } from '../suppressionMirrorScheduler';
import { supersedesBlockedRow } from '../../blockedEmails/lookup';
import type { TransportOutcomeEvent } from '../../analytics/transportOutcomes';
import type { MailStream } from '../../analytics/reputationEnforcement';
import type { SendRef } from './types';
import type { SendTimeGroup } from '../../lib/validators/sendTime';
import { abVariantStatDelta } from './abVariantStats';
import { sendTimeStatDelta, type SendTimeEngagementEffect } from './sendTimeEffects';

// ─── Effects (a discriminated list returned by reducers) ────────────────────

/**
 * Per-lifecycle wrapper around the shared `RecordContactActivityArgs`
 * distributed union. Every lifecycle that writes contact activity rows
 * (Send, DOI, Topic subscription) uses this same effect kind; the
 * runner just calls `recordContactActivity` with the variant.
 */
type ContactActivityEffect = {
	[L in ContactActivityType]: {
		kind: 'contact_activity';
		literal: L;
		contactId: Id<'contacts'>;
		metadata: MetadataFor<L>;
		occurredAt: number;
	};
}[ContactActivityType];

export type Effect =
	| {
			kind: 'blocklist_insert';
			email: string;
			reason: 'bounced' | 'complained';
			bounceType?: 'hard' | 'soft';
			source: SendRef;
	  }
	| {
			// Overwrite the recipient contact's running soft-bounce counter
			// (set to an absolute value, computed by the reducer from the
			// already-loaded contact). `count: 0` is the delivered reset.
			kind: 'contact_soft_bounce_count';
			contactId: Id<'contacts'>;
			count: number;
	  }
	| ContactActivityEffect
	| {
			kind: 'campaign_stats_bounced';
			campaignId: Id<'campaigns'>;
			isHard: boolean;
			previousBounceType?: 'soft';
			/** A hard bounce about the address, not a refusal of our IP or domain. */
			isAddressRefusal?: true;
			sentAt?: number;
			at: number;
	  }
	| {
			kind: 'campaign_stats_complained';
			campaignId: Id<'campaigns'>;
			sentAt?: number;
	  }
	| {
			kind: 'campaign_stats_sent';
			campaignId: Id<'campaigns'>;
			/** The fallback carried it, which has a counter of its own. */
			isFallback: boolean;
			// The A/B variant, which gets its own counters too.
			abVariant?: 'A' | 'B';
	  }
	| {
			kind: 'campaign_stats_failed';
			campaignId: Id<'campaigns'>;
	  }
	| {
			kind: 'campaign_stats_cancelled';
			campaignId: Id<'campaigns'>;
	  }
	| {
			kind: 'campaign_stats_delivered';
			campaignId: Id<'campaigns'>;
			at: number;
			// The send-time optimization arm, which gets its own counter too.
			sendTimeGroup?: SendTimeGroup;
			abVariant?: 'A' | 'B';
	  }
	| {
			kind: 'campaign_stats_opened';
			campaignId: Id<'campaigns'>;
			at: number;
			// The send-time optimization arm, which gets its own counter too.
			sendTimeGroup?: SendTimeGroup;
			abVariant?: 'A' | 'B';
	  }
	| {
			kind: 'campaign_stats_automated_opened';
			campaignId: Id<'campaigns'>;
	  }
	| {
			kind: 'campaign_stats_automated_clicked';
			campaignId: Id<'campaigns'>;
	  }
	| {
			kind: 'campaign_stats_clicked';
			campaignId: Id<'campaigns'>;
			at: number;
			// The send-time optimization arm, which gets its own counter too.
			sendTimeGroup?: SendTimeGroup;
			abVariant?: 'A' | 'B';
	  }
	| {
			kind: 'content_scan_complaint';
			campaignId: Id<'campaigns'>;
			contactEmail: string;
	  }
	| {
			kind: 'reputation_update';
			eventType: 'send' | 'deliver' | 'bounce' | 'hard_bounce' | 'complaint';
			domain?: string;
			stream: MailStream;
			/** A hard bounce the receiver gave our IP or domain, not the address. */
			isSenderRefusal?: true;
	  }
	| {
			// Per-cell, per-arm DELIVERABILITY counter. Reuses this
			// existing effect list rather than a parallel event stream: the cell
			// and arm are learned by joining the send to its `sendAssignments`
			// row, and a send without one records nothing.
			kind: 'transport_outcome';
			sendId: string;
			event: TransportOutcomeEvent;
			at: number;
	  }
	| {
			kind: 'attachment_cleanup';
			storageIds: ReadonlyArray<string>;
	  }
	| {
			kind: 'daily_stats_bump';
			field: 'sent' | 'delivered' | 'opened' | 'clicked';
			at: number;
	  }
	| {
			kind: 'customer_webhook';
			spec: FanoutSpec;
	  }
	| SendTimeEngagementEffect;

/**
 * The ONE constructor for the per-cell outcome effect. Every site that records
 * a transport outcome (the dispatcher's queued→terminal accounting and the
 * transition map, plus `reduceDeliveryObservation`/`reduceOpened`/
 * `reduceClicked` under their shipped uniqueness gates, and the two emitters
 * outside this module — `delivery/unsubscribeOutcome.ts`, which has a contact
 * rather than a transition to start from, and `delivery/deferralOutcome.ts`,
 * whose observation moves the send nowhere at all) goes through this, so the
 * effect's shape is declared once next to the union it belongs to.
 */
export const transportOutcomeEffect = (
	ref: SendRef,
	event: TransportOutcomeEvent,
	at: number
): Effect => ({ kind: 'transport_outcome', sendId: ref.id, event, at });

// ─── Runner — applies the patch, dispatches effects, schedules fanout ───────

export async function applyEffects(
	ctx: MutationCtx,
	effects: ReadonlyArray<Effect>
): Promise<void> {
	for (const effect of effects) {
		switch (effect.kind) {
			case 'blocklist_insert': {
				const normalized = normalizeEmail(effect.email);
				const existing = await ctx.db
					.query('blockedEmails')
					.withIndex('by_email', (q) => q.eq('email', normalized))
					.first();
				if (existing) {
					// THE BLOCKLIST KEEPS ONE ROW PER ADDRESS, so an existing row has to
					// be able to ABSORB stronger later evidence instead of swallowing it.
					// Two upgrades exist, weakest evidence class first:
					//
					//  - A MARKETING-ONLY row (the sunset engine's `unengaged` hygiene
					//    decision) says nothing at all about the mailbox — which is why
					//    transactional mail still goes out to it. If that transactional
					//    mail then hard-bounces or draws a complaint, THAT is evidence
					//    about the mailbox and must replace the reason outright.
					//    Otherwise the address stays permanently sendable on the
					//    transactional scope, keeps bouncing, and the MTA backstop never
					//    hears about it.
					//  - A SOFT bounce, which expires, yields to a hard bounce or a
					//    complaint, which do not, and once expired to a new soft bounce
					//    that starts its window again (`supersedesBlockedRow`). The
					//    mirror refresh below changes the MTA backstop to match.
					//
					// `effect.reason` is only ever 'bounced' | 'complained', i.e. always
					// mailbox-level evidence, so the marketing-only row always yields.
					const now = Date.now();
					const upgradesMarketingOnly = isMarketingOnlyBlockReason(existing.reason);
					const supersedesSoftBounce = supersedesBlockedRow(existing, effect, now);
					if (!upgradesMarketingOnly && !supersedesSoftBounce) break;
					const bounceType = effect.bounceType;
					await ctx.db.patch(existing._id, {
						reason: effect.reason,
						bounceType,
						// A soft bounce's window starts with this evidence, whatever row it
						// replaced, as its MTA mirror's does.
						...(bounceType === 'soft' ? { createdAt: now } : {}),
						// THE NOTE MUST NOT OUTLIVE THE REASON IT EXPLAINED. A
						// marketing-only row carries the sunset engine's note ("no
						// engagement for N days"); once mailbox evidence has replaced the
						// reason, that sentence describes a decision this row no longer
						// records — and the suppression screen both renders it and
						// free-text searches it, so a `bounced` row would explain itself
						// as a hygiene pause. Patching to `undefined` is how Convex clears
						// an optional field. The soft→hard upgrade keeps its note: that
						// one is bounce provenance and still true.
						...(upgradesMarketingOnly ? { notes: undefined } : {}),
						sourceType: effect.source.kind === 'campaign' ? 'emailSend' : 'transactionalSend',
						sourceEmailSendId: effect.source.kind === 'campaign' ? effect.source.id : undefined,
						sourceTransactionalSendId:
							effect.source.kind === 'transactional' ? effect.source.id : undefined,
					});
					await scheduleSuppressionMirror(ctx, {
						email: normalized,
						reason: effect.reason,
						...(bounceType ? { bounceType } : {}),
					});
					break;
				}
				await ctx.db.insert('blockedEmails', {
					email: normalized,
					reason: effect.reason,
					...(effect.bounceType ? { bounceType: effect.bounceType } : {}),
					sourceType: effect.source.kind === 'campaign' ? 'emailSend' : 'transactionalSend',
					...(effect.source.kind === 'campaign'
						? { sourceEmailSendId: effect.source.id }
						: { sourceTransactionalSendId: effect.source.id }),
					createdAt: Date.now(),
				});
				// Mirror this suppression to the MTA's Redis backstop so the
				// last-hop dispatch check can catch the automation/agent
				// outbound paths that bypass the app-level blocklist check
				// (the MTA list is otherwise fed only by MTA-internal events).
				// Fire-and-forget; never rolls back the insert.
				await scheduleSuppressionMirror(ctx, {
					email: normalized,
					reason: effect.reason,
					...(effect.bounceType ? { bounceType: effect.bounceType } : {}),
				});
				break;
			}
			case 'contact_soft_bounce_count': {
				await ctx.db.patch(effect.contactId, {
					softBounceCount: effect.count,
				});
				break;
			}
			case 'contact_activity': {
				// Correlated-unions: TS widens `literal`/`metadata` once the
				// effect variant is destructured. The source-side effect type
				// (`ContactActivityEffect`) already enforces the correlation,
				// so the cast is safe.
				const args: RecordContactActivityArgs = {
					literal: effect.literal,
					contactId: effect.contactId,
					metadata: effect.metadata,
					occurredAt: effect.occurredAt,
				} as RecordContactActivityArgs;
				await recordContactActivity(ctx, args);
				break;
			}
			// campaign_stats_* events bump a RANDOM shard of campaignStatShards
			// (not the single campaigns row) so a blast's per-recipient counter
			// writes don't contend; a rollup cron sums shards into campaigns.stats*.
			case 'campaign_stats_bounced': {
				await bumpCampaignStats(
					ctx,
					effect.campaignId,
					effect.previousBounceType === 'soft'
						? { statsSoftBounced: -1, statsHardBounced: 1 }
						: {
								statsBounced: 1,
								...(effect.isHard ? { statsHardBounced: 1 } : { statsSoftBounced: 1 }),
							}
				);
				if (effect.isAddressRefusal) {
					await recordPauseFeedback(ctx, effect.campaignId, 'refused', effect.sentAt);
				}
				break;
			}
			case 'campaign_stats_complained': {
				await recordPauseFeedback(ctx, effect.campaignId, 'complained', effect.sentAt);
				break;
			}
			case 'campaign_stats_sent': {
				await bumpCampaignStats(ctx, effect.campaignId, {
					statsSent: 1,
					...(effect.isFallback ? { statsFallback: 1 } : {}),
					...abVariantStatDelta(effect.abVariant, 'sent'),
				});
				break;
			}
			case 'campaign_stats_failed': {
				await bumpCampaignStats(ctx, effect.campaignId, { statsFailed: 1 });
				break;
			}
			case 'campaign_stats_cancelled': {
				await bumpCampaignStats(ctx, effect.campaignId, { statsCancelled: 1 });
				break;
			}
			case 'campaign_stats_delivered': {
				await bumpCampaignStats(ctx, effect.campaignId, {
					statsDelivered: 1,
					...sendTimeStatDelta(effect.sendTimeGroup, 'delivered'),
					...abVariantStatDelta(effect.abVariant, 'delivered'),
				});
				break;
			}
			case 'campaign_stats_opened': {
				await bumpCampaignStats(ctx, effect.campaignId, {
					statsOpened: 1,
					...sendTimeStatDelta(effect.sendTimeGroup, 'opened'),
					...abVariantStatDelta(effect.abVariant, 'opened'),
				});
				break;
			}
			case 'campaign_stats_automated_opened': {
				await bumpCampaignStats(ctx, effect.campaignId, { statsAutomatedOpened: 1 });
				break;
			}
			case 'campaign_stats_automated_clicked': {
				await bumpCampaignStats(ctx, effect.campaignId, { statsAutomatedClicked: 1 });
				break;
			}
			case 'campaign_stats_clicked': {
				await bumpCampaignStats(ctx, effect.campaignId, {
					statsClicked: 1,
					...sendTimeStatDelta(effect.sendTimeGroup, 'clicked'),
					...abVariantStatDelta(effect.abVariant, 'clicked'),
				});
				break;
			}
			case 'content_scan_complaint': {
				const scan = await ctx.db
					.query('contentScanResults')
					.withIndex('by_resource', (q) =>
						q.eq('resourceType', 'campaign').eq('resourceId', effect.campaignId)
					)
					.first();
				if (!scan) break;
				await ctx.db.patch(scan._id, {
					flags: [
						...scan.flags,
						{
							type: 'suspicious_pattern' as const,
							severity: 'low' as const,
							description: 'Spam complaint received (feedback loop)',
							match: effect.contactEmail,
						},
					],
				});
				break;
			}
			case 'reputation_update': {
				await ctx.scheduler.runAfter(0, internal.analytics.sendingReputation.recordEvent, {
					eventType: effect.eventType,
					...(effect.domain ? { domain: effect.domain } : {}),
					stream: effect.stream,
					...(effect.isSenderRefusal ? { isSenderRefusal: true } : {}),
				});
				break;
			}
			case 'transport_outcome': {
				// SCHEDULED, like `reputation_update` above and for the same reason:
				// the bump lands on one shard of a bucket every recipient of the cell
				// writes to that day, and applying it inline makes an OCC conflict
				// there retry this whole transaction — the send patch, the campaign
				// counters, the fanout — during exactly the open waves that make the
				// conflict likely. The measurement is fail-soft either way (the
				// scheduled mutation swallows its own failures), so it has no claim
				// on the transition's atomicity.
				await ctx.scheduler.runAfter(0, internal.analytics.transportOutcomes.recordOutcomeForSend, {
					sendId: effect.sendId,
					event: effect.event,
					at: effect.at,
				});
				break;
			}
			case 'attachment_cleanup': {
				for (const storageId of effect.storageIds) {
					try {
						await ctx.storage.delete(storageId as Id<'_storage'>);
					} catch (err) {
						logWarn(`[sendLifecycle] failed to delete attachment blob ${storageId}:`, err);
					}
				}
				break;
			}
			case 'daily_stats_bump': {
				await bumpSendDailyStat(ctx, effect.field, effect.at);
				break;
			}
			case 'customer_webhook': {
				await scheduleFanout(ctx, effect.spec);
				break;
			}
			case 'send_time_engagement': {
				// SCHEDULED, like `transport_outcome`: the fold also bumps a shard of
				// the organization histogram, which every open of a blast writes to.
				await ctx.scheduler.runAfter(0, internal.analytics.sendTimeProfileSync.recordEngagement, {
					contactId: effect.contactId,
					engagement: effect.engagement,
					at: effect.at,
				});
				break;
			}
			default: {
				// Exhaustive over `Effect` AT COMPILE TIME. Without this binding,
				// DELETING a case still compiles and the effect is silently never
				// applied — the reader-with-no-writer shape one level down, and only the
				// integration cases would notice.
				const exhaustive: never = effect;
				// AT RUNTIME THE LOOP MUST NOT STOP. Nothing in the type system covers an
				// effect that reaches this runner from another build — a job scheduled by
				// the previous deploy, a shape read back out of a payload — and returning
				// here would drop every REMAINING effect in the list: the blocklist
				// insert, the campaign counters, the webhook fanout, none of which have
				// anything to do with the tag we could not read. One unapplied effect is
				// the smaller loss, and it is the one this arm takes.
				//
				// THE TAG ONLY. An effect this build cannot name may still be carrying a
				// recipient address, and a warning is not a PII sink.
				logWarn(
					'[sendLifecycle] skipped effect with unknown kind:',
					String((exhaustive as { kind?: unknown }).kind)
				);
				break;
			}
		}
	}
}
