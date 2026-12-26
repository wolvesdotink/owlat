/**
 * The reads the campaign send orchestrator's PREP step (`send.ts:
 * startCampaignSend`) makes: the content scan with its Safe Browsing verdict
 * cache, and the public archive snapshot the preparation commit stores.
 */

import { nanoid } from 'nanoid';
import {
	checkUrlReputation,
	urlReputationToFlags,
	type ContentFlag,
	type UrlReputationCache,
} from '@owlat/email-scanner';
import { escapeHtml } from '@owlat/shared/html';
import type { ActionCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import { getOptional } from '../lib/env';
import type { GmailPromotion } from '../lib/validators/campaigns';
import { composeForSend } from '../delivery/sendComposition';
import type { ArchiveSnapshot } from './archiveQueries';
import { combineContentScan, type CampaignVersion, type ContentScanVerdict } from './sendPlanning';
import { scanPublishableVariants } from '../transactional/lifecycleReducer';
import { htmlTranslationEntries } from '../lib/emailJson';

// Convex-backed implementation of the email-scanner's `UrlReputationCache`,
// persisting Safe Browsing verdicts in the `urlReputationCache` table so
// repeated links across campaign content scans are served from cache rather
// than re-querying Google. `get` honors the stored TTL (a miss past expiry);
// `set` upserts by url hash. Caching is best-effort — a cache read/write
// failure must not abort the scan, so both paths swallow errors and degrade to
// an uncached check.
export function makeUrlReputationCache(ctx: ActionCtx): UrlReputationCache {
	return {
		async get(urlHash) {
			try {
				return await ctx.runQuery(internal.campaigns.sendQueries.getUrlReputationVerdict, {
					urlHash,
				});
			} catch {
				return null;
			}
		},
		async set(urlHash, verdict) {
			try {
				// checkpoint: a best-effort verdict cache, not campaign state; a write
				// that stands after the send fails costs nothing but a cache hit.
				await ctx.runMutation(internal.campaigns.sendQueries.upsertUrlReputationVerdict, {
					urlHash,
					verdict: verdict.verdict,
					source: verdict.source,
					threats: verdict.threats,
					checkedAt: verdict.checkedAt,
					expiresAt: verdict.expiresAt,
				});
			} catch {
				// Best-effort cache write — ignore.
			}
		},
	};
}

/**
 * The public archive copy, when the campaign archives (its own setting, else
 * the org's `campaigns.archive` default) and SITE_URL is set. The "view in
 * browser" URL is re-derived per page by the walker from the stored
 * `archiveToken`, so only the snapshot is composed here.
 */
export async function composeArchiveSnapshot(
	ctx: ActionCtx,
	campaign: Doc<'campaigns'>,
	subject: string,
	htmlContent: string
): Promise<ArchiveSnapshot | undefined> {
	const siteUrl = getOptional('SITE_URL');
	if (!siteUrl) return undefined;
	const resolvedFlags = await ctx.runQuery(internal.workspaces.featureFlags.getResolvedFlags, {});
	const archiveEnabled = campaign.archiveEnabled ?? resolvedFlags['campaigns.archive'] ?? false;
	if (!archiveEnabled) return undefined;
	const composed = composeForSend({
		kind: 'archive_snapshot',
		template: { subject, htmlContent },
	});
	return { archiveToken: nanoid(24), archiveHtmlContent: composed.html, archiveSubject: subject };
}

/**
 * A Gmail promotion as text and a link, the way a reader sees it. In the mail
 * it is a script element, which the scanner skips. It goes ahead of the body,
 * because a scan of a very long email stops before its end.
 */
function promotionScanHtml({ description, discountCode, image }: GmailPromotion): string {
	const text = [description, discountCode].filter(Boolean).join(' ');
	return `<p>${escapeHtml(text)}</p>${image ? `<a href="${escapeHtml(image.link)}"></a>` : ''}`;
}

/**
 * The content verdict for what a campaign sends: that of its worst version
 * (`campaignVersions`). Each is judged alone, since the scanner's size cap counts
 * per email.
 */
export async function scanCampaignContent(
	ctx: ActionCtx,
	campaign: Pick<Doc<'campaigns'>, 'gmailPromotion'>,
	versions: readonly CampaignVersion[]
): Promise<ContentScanVerdict> {
	let worst: ContentScanVerdict = { flags: [], score: 0 };
	for (const version of versions) {
		const verdict = await scanCampaignVersion(ctx, campaign, version);
		if (verdict.score > worst.score) worst = verdict;
	}
	return worst;
}

/**
 * The verdict for one version: the scanner's score plus the URL reputation
 * flags. The walker sends each recipient the translation for their language
 * (`sendQueries.getEmailTemplateForLanguage`), so every stored translation is
 * scanned, and its links checked, with the default and its text body; the version's subject override replaces the subject of each. The Gmail
 * promotion is scanned with the default: Gmail shows it beside every version.
 */
async function scanCampaignVersion(
	ctx: ActionCtx,
	campaign: Pick<Doc<'campaigns'>, 'gmailPromotion'>,
	{ template, subject }: CampaignVersion
): Promise<ContentScanVerdict> {
	const htmlContent = template.htmlContent ?? '';
	const promotion = campaign.gmailPromotion ? promotionScanHtml(campaign.gmailPromotion) : '';
	const base = scanPublishableVariants(
		{ ...template, htmlContent: promotion + htmlContent },
		subject
	);

	const safeBrowsingApiKey = getOptional('GOOGLE_SAFE_BROWSING_API_KEY');
	let urlFlags: ContentFlag[] = [];
	if (safeBrowsingApiKey) {
		try {
			const sentHtml = [
				promotion + htmlContent,
				...htmlTranslationEntries(template.htmlTranslations).map((entry) => entry.htmlContent),
			].join('\n');
			const urlResults = await checkUrlReputation(sentHtml, {
				apiKey: safeBrowsingApiKey,
				cache: makeUrlReputationCache(ctx),
				plainText: template.plainTextContent,
			});
			urlFlags = urlReputationToFlags(urlResults);
		} catch {
			// URL reputation check failure should not block campaign sending
		}
	}
	return combineContentScan(base, urlFlags);
}
