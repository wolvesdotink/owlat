/**
 * Where a campaign opens. Once a campaign is sending or sent the editor refuses
 * it, so every link to a campaign goes to its report from then on, however long
 * ago it went out. A campaign that paused itself is still `sending`, and its
 * report is where it is resumed. A cancelled one never went out, so it has
 * nothing to report.
 */
export function campaignOpensReport(status: string): boolean {
	return status === 'sent' || status === 'sending';
}

export function campaignHref(campaign: { _id: string; status: string }): string {
	const page = campaignOpensReport(campaign.status) ? 'report' : 'edit';
	return `/dashboard/campaigns/${campaign._id}/${page}`;
}
