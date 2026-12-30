import type { AreaCatalog } from './types';

export const MARKETING_CATALOG: AreaCatalog = {
	'automations/automations:list': { summary: 'List the automations.' },
	'automations/automations:get': { summary: 'Read an automation with its steps.' },
	'automations/automations:create': { summary: 'Create an automation as a draft.' },
	'automations/automations:update': { summary: 'Change the name or description of an automation.' },
	'automations/automations:updateTrigger': { summary: 'Change what starts an automation.' },
	'automations/automations:setTopic': {
		summary: 'Set the topic the emails of an automation belong to.',
	},
	'automations/automations:activate': {
		summary: 'Activate an automation. It then sends email to contacts by itself.',
	},
	'automations/automations:pause': { summary: 'Pause an automation.' },
	'automations/automations:resume': { summary: 'Resume a paused automation.' },
	'automations/automations:duplicate': { summary: 'Copy an automation as a draft.' },
	'automations/automations:remove': {
		summary: 'Delete an automation. It can be restored for 30 days.',
	},
	'automations/automations:restore': { summary: 'Restore a deleted automation.' },
	'automations/deletion:listDeleted': {
		summary: 'List the deleted automations that can be restored.',
	},
	'automations/steps:addStep': { summary: 'Add a step to an automation.' },
	'automations/steps:updateStep': { summary: 'Change a step of an automation.' },
	'automations/steps:removeStep': { summary: 'Remove a step from an automation.' },
	'automations/steps:reorderSteps': { summary: 'Change the order of the steps of an automation.' },
	'automations/health:summaries': { summary: 'Read the health of automations.' },
	'automations/analytics:getAutomationStats': { summary: 'Read the numbers of an automation.' },
	'automations/analytics:getStepAnalytics': {
		summary: 'Read the numbers of each step of an automation.',
	},
	'automations/analytics:getAutomationRuns': { summary: 'List the runs of an automation.' },
	'campaigns/campaigns:updateAudience': {
		summary: 'Set the topic or segment a draft campaign goes to.',
	},
	'campaigns/campaigns:duplicate': { summary: 'Copy a campaign as a draft.' },
	'campaigns/campaigns:setArchiveEnabled': {
		summary: 'Show or hide the public archive page of a sent campaign.',
	},
	'campaigns/campaigns:restore': { summary: 'Restore a deleted campaign.' },
	'campaigns/deletion:listDeleted': { summary: 'List the deleted campaigns that can be restored.' },
	'campaigns/abTest:enableABTest': { summary: 'Set up an A/B test on a draft campaign.' },
	'campaigns/abTest:disableABTest': { summary: 'Remove the A/B test from a draft campaign.' },
	'campaigns/gmailPromotion:get': { summary: 'Read the Gmail promotion of a campaign.' },
	'campaigns/gmailPromotion:update': {
		summary: 'Set the Gmail promotion of a campaign, or remove it with null.',
	},
	'campaigns/audienceResolution:countRecipients': {
		summary: 'Count the recipients of an audience.',
	},
	'campaigns/capacityPreflight:getCampaignCapacityPlan': {
		summary: 'Estimate how long a campaign to an audience would take.',
	},
};
