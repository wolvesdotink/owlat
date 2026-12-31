import type { AreaCatalog } from './types';

export const REPORTS_CATALOG: AreaCatalog = {
	'analytics/dashboard:getStats': { summary: 'Read the main numbers of the workspace.' },
	'analytics/dashboard:getRecentActivity': {
		summary: 'List the recent activity of the workspace.',
		hidesUrls: true,
	},
	'analytics/marketingOverview:get': { summary: 'Read the numbers of all campaigns together.' },
	'analytics/reputationQueries:getSendingOverview': {
		summary: 'Read the warm-up and reputation state.',
	},
	'analytics/reputationQueries:getDeliveryDomainTable': {
		summary: 'Read the delivery rates of each domain.',
	},
	'analytics/reputationSnapshots:getDeliverySnapshots': {
		summary: 'Read the daily delivery rates.',
	},
	'analytics/complianceTelemetry:getComplianceTelemetry': {
		summary: 'Read bounce, complaint and unsubscribe rates.',
	},
	'contacts/analytics:getAudienceStats': { summary: 'Count the contacts.' },
	'contacts/analytics:getSubscriberGrowth': {
		summary: 'Read how the number of contacts changed in 30 days.',
	},
	'delivery/deliverabilityDashboard:getDeliverabilityDashboard': {
		summary: 'Compare the results of this server with those of the relay.',
	},
	'delivery/health:getDeliveryHealth': { summary: 'Read whether delivery is healthy.' },
	'delivery/postmaster:getPostmasterStatus': {
		summary: 'Read what Google Postmaster Tools reports.',
	},
	'delivery/outgoing:outgoingSummary': {
		summary: 'Count the outgoing emails that need attention.',
	},
	'delivery/outgoing:listOutgoing': { summary: 'List the outgoing emails.' },
	'delivery/sends:getStatsByCampaign': { summary: 'Read the numbers of a campaign.' },
	'delivery/sends:getLinkClickStats': {
		summary: 'Read how often each link of a campaign was clicked.',
	},
	'delivery/sends:getOpensTimeline': { summary: 'Read when a campaign was opened.' },
	'delivery/sends:getOpenedContacts': { summary: 'List the contacts who opened a campaign.' },
	'delivery/sends:getClickedContacts': { summary: 'List the contacts who clicked in a campaign.' },
	'delivery/sendFailures:getFailureSummary': {
		summary: 'Read why emails of a campaign did not arrive.',
	},
	'delivery/sendFailures:getUndeliveredContacts': {
		summary: 'List the contacts a campaign did not reach.',
	},
	'campaigns/abTest:getABTestStats': { summary: 'Read the numbers of an A/B test.' },
	'campaigns/analytics:getComparableSentCampaigns': {
		summary: 'List sent campaigns to compare with.',
	},
	'campaigns/sendPlanQueries:listCampaignSendPlans': {
		summary: 'Read the progress of campaigns that are sending.',
	},
	'webhooks/unresolvedFeedback:getSummary': {
		summary: 'Count the bounces and complaints that match no email.',
	},
	'auditActions/logs:list': {
		summary: 'List the audit log. Only the origin of web addresses is shown.',
		hidesUrls: true,
	},
	'auditActions/logs:getStats': { summary: 'Count the audit log entries by action.' },
};
