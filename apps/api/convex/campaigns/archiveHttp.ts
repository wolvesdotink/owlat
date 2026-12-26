/**
 * Campaign archive HTTP endpoint — GET /archive/{token}?v={version}. Returns the
 * snapshotted HTML of a sent campaign with archive enabled, in the version the
 * link names. Wrapped by the **Public token endpoint (module)** for the uniform
 * shell shape.
 */

import { internal } from '../_generated/api';
import { ARCHIVE_VERSION_PARAM } from './archiveQueries';
import { ADMISSION_REFUSED, publicTokenEndpoint } from '../lib/publicTokenEndpoint';

interface ArchiveData {
	html: string;
	subject: string;
	language?: string;
	sentAt: number;
	organizationName: string;
}

/**
 * GET /archive/{token}.
 */
export const getCampaignArchive = publicTokenEndpoint(
	{
		path: '/archive/:token',
		method: 'GET',
		rateLimit: 'subscriptionManagement',
		rateLimitKeyMode: 'ip+token',
		cors: 'GET, OPTIONS',
		resultMode: 'action',
	},
	async (ctx, { token, request, admit }) => {
		const archive = await ctx.runQuery<ArchiveData | null>(
			internal.campaigns.archiveQueries.getCampaignByArchiveToken,
			{
				archiveToken: token,
				version: new URL(request.url).searchParams.get(ARCHIVE_VERSION_PARAM) ?? undefined,
			}
		);

		if (!archive) {
			return {
				ok: false,
				reason: 'archive_not_found',
				message: 'Archive not found',
				status: 404,
			};
		}

		if (!(await admit())) return ADMISSION_REFUSED;
		return {
			ok: true,
			headers: { 'Cache-Control': 'public, max-age=3600' },
			data: {
				html: archive.html,
				subject: archive.subject,
				language: archive.language,
				sentAt: archive.sentAt,
				organizationName: archive.organizationName,
			},
		};
	}
);
