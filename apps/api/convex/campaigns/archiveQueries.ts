import { v } from 'convex/values';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import type { ErasureBudget } from '../contacts/erasure/budget';
import { composeForSend, personalizeSubject } from '../delivery/sendComposition';
import { internalMutation } from '../lib/writeFence';
import { resolveStoredFeatureFlags } from '../lib/featureFlags';
import type { FeatureFlagState } from '@owlat/shared/featureFlags';
import { isLive } from '../lib/softDelete';
import { findPreparedSendJob } from './sendJob';
import { isArchivePublic } from './sendPlanning';

/** The query parameter of a "View in browser" link that names the version sent. */
export const ARCHIVE_VERSION_PARAM = 'v';

/**
 * Get campaign archive data by archive token: the version the link names, else
 * the campaign's own copy. A link without a version (the report's, or one
 * mailed before links carried one) and a version this campaign never sent both
 * open the campaign's copy.
 *
 * Only returns data for live (not deleted) sent campaigns that archive (see
 * `isArchivePublic`), and only while the `campaigns` feature is on. A version
 * that was sent also opens while the campaign is still sending: an A/B test or
 * a multi-day send can stay there for days after its first readers got their
 * mail.
 *
 * The stored subjects are the template's, merge tags included, so they are
 * filled here with the placeholder contact the stored bodies were composed for.
 */
export const getCampaignByArchiveToken = internalQuery({
	args: { archiveToken: v.string(), version: v.optional(v.string()) },
	handler: async (ctx, args) => {
		const campaign = await ctx.db
			.query('campaigns')
			.withIndex('by_archive_token', (q) => q.eq('archiveToken', args.archiveToken))
			.first();

		// A deleted campaign's public archive goes with it (and comes back on restore).
		if (!isLive(campaign)) return null;
		if (campaign.status !== 'sent' && campaign.status !== 'sending') return null;
		if (!isArchivePublic(campaign) || !campaign.archiveHtmlContent) return null;
		const { version } = args;
		const copy = version ? await findArchiveCopy(ctx, campaign._id, version) : null;
		if (!copy && campaign.status !== 'sent') return null;

		// Get instance display name
		const orgSettings = await ctx.db.query('instanceSettings').first();
		const flags = resolveStoredFeatureFlags((orgSettings?.featureFlags ?? {}) as FeatureFlagState);
		if (!flags.campaigns) return null;

		const htmlContent = copy?.htmlContent ?? campaign.archiveHtmlContent;
		const subject = copy?.subject ?? campaign.archiveSubject ?? campaign.subject ?? campaign.name;
		return {
			html: htmlContent,
			subject: personalizeSubject({
				kind: 'archive_snapshot',
				template: { subject, htmlContent },
			}),
			...(copy?.language !== undefined ? { language: copy.language } : {}),
			sentAt: campaign.sentAt,
			organizationName: orgSettings?.defaultFromName ?? 'Unknown',
		};
	},
});

/** The public archive copy of a campaign, written once per send. */
export interface ArchiveSnapshot {
	readonly archiveToken: string;
	readonly archiveHtmlContent: string;
	readonly archiveSubject: string;
}

/**
 * Store archive snapshot on a campaign. The send preparation commit writes it
 * through `writeArchiveSnapshot`; this mutation is what a preparation action
 * of the previous release calls. Once the new commit prepared the send, the
 * walker is mailing its archive link, or already has if the send completed,
 * so a late call from such an action must not replace the token those emails
 * point at.
 */
export const setArchiveSnapshot = internalMutation({
	args: {
		campaignId: v.id('campaigns'),
		archiveToken: v.string(),
		archiveHtmlContent: v.string(),
		archiveSubject: v.string(),
	},
	handler: async (ctx, { campaignId, ...snapshot }) => {
		if (await findPreparedSendJob(ctx, campaignId)) return;
		await writeArchiveSnapshot(ctx, campaignId, snapshot, Date.now());
	},
});

/** `setArchiveSnapshot` inside the caller's transaction. */
export async function writeArchiveSnapshot(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	snapshot: ArchiveSnapshot,
	now: number
): Promise<void> {
	await ctx.db.patch(campaignId, {
		archiveToken: snapshot.archiveToken,
		archiveHtmlContent: snapshot.archiveHtmlContent,
		archiveSubject: snapshot.archiveSubject,
		updatedAt: now,
	});
}

/** What one bucket of a page is sent with, as far as its browser copy goes. */
interface SentVersion {
	readonly subject: string;
	readonly htmlContent: string;
	readonly footerLanguage?: string;
	readonly viewInBrowserUrl?: string;
}

/**
 * Keep the browser copy of what a page's bucket is sent with, and return the
 * link its readers get: the campaign's link plus the copy's version. Called in
 * the transaction that enqueues the bucket, so a version exists exactly when
 * someone was sent it. Without a link (the campaign does not archive) there is
 * nothing to keep.
 *
 * The version is a digest of the content, not a language or variant name: a
 * link tells its reader nothing about the other versions, and a template
 * edited between two pages, or before an A/B winner goes out, gets a copy of
 * its own. A page reads at most one stored copy per bucket, about the size of
 * the HTML the bucket already carries.
 */
export async function keepArchiveCopy(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	sent: SentVersion
): Promise<string | undefined> {
	if (!sent.viewInBrowserUrl) return undefined;
	const { subject, htmlContent, footerLanguage: language } = sent;
	const version = await versionOf([language ?? '', subject, htmlContent]);
	if (!(await findArchiveCopy(ctx, campaignId, version))) {
		// The placeholder contact, like the campaign's own copy: readers share it.
		const composed = composeForSend({
			kind: 'archive_snapshot',
			template: { subject, htmlContent },
		});
		await ctx.db.insert('campaignArchiveCopies', {
			campaignId,
			version,
			...(language !== undefined ? { language } : {}),
			subject: composed.subject,
			htmlContent: composed.html,
			createdAt: Date.now(),
		});
	}
	// Appended as text: a malformed SITE_URL must not stop the page's commit.
	return `${sent.viewInBrowserUrl}&${ARCHIVE_VERSION_PARAM}=${version}`;
}

async function findArchiveCopy(ctx: QueryCtx, campaignId: Id<'campaigns'>, version: string) {
	return await ctx.db
		.query('campaignArchiveCopies')
		.withIndex('by_campaign_and_version', (q) =>
			q.eq('campaignId', campaignId).eq('version', version)
		)
		.first();
}

/** 128 bits of SHA-256 over the parts, NUL-separated so two splits cannot digest alike. */
async function versionOf(parts: readonly string[]): Promise<string> {
	const bytes = new TextEncoder().encode(parts.join('\u0000'));
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Delete a campaign's browser copies within `budget`; false when it ran out
 * first and some are left.
 */
export async function deleteArchiveCopies(
	ctx: MutationCtx,
	campaignId: Id<'campaigns'>,
	budget: ErasureBudget
): Promise<boolean> {
	while (!budget.isExhausted) {
		const chunk = budget.chunk();
		const copies = await ctx.db
			.query('campaignArchiveCopies')
			.withIndex('by_campaign_and_version', (q) => q.eq('campaignId', campaignId))
			.take(chunk);
		for (const copy of copies) {
			budget.charge(copy);
			await ctx.db.delete(copy._id);
		}
		if (copies.length < chunk) return true;
	}
	return false;
}
