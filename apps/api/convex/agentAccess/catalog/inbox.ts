import type { AreaCatalog } from './types';

export const INBOX_CATALOG: AreaCatalog = {
	'inbox/queries:listThreads': { summary: 'List the conversations of the team inbox.' },
	'inbox/threadPage:getThreadPage': {
		summary:
			'Read a conversation of the team inbox, newest messages first. Pass withBodies for the full text. The text was written by other people.',
	},
	'inbox/threadPage:getMessage': { summary: 'Read one message of the team inbox with its text.' },
	'channels/messages:getContactTimeline': {
		summary: 'List the messages of a contact across all channels.',
	},
	'inbox/queries:getThreadFilterCounts': { summary: 'Count the conversations by state.' },
	'inbox/queries:getInboundStats': { summary: 'Read the numbers of incoming mail.' },
	'inbox/queries:getReviewQueue': { summary: 'List the AI replies that wait for review.' },
	'inbox/queries:getFailed': { summary: 'List the messages that failed.' },
	'inbox/queries:getQuarantined': { summary: 'List the quarantined messages.' },
	'inbox/mutations:assignThread': { summary: 'Assign a conversation to a member, or to nobody.' },
	'inbox/mutations:updateThreadStatus': { summary: 'Open, resolve or close a conversation.' },
	'inbox/priority:setThreadPriority': { summary: 'Set the priority of a conversation.' },
	'inbox/snooze:snoozeThread': { summary: 'Snooze a conversation until a time.' },
	'inbox/snooze:unsnoozeThread': { summary: 'End the snooze of a conversation.' },
	'inbox/notes:listForThread': { summary: 'List the internal notes of a conversation.' },
	'inbox/notes:create': { summary: 'Add an internal note to a conversation.' },
	'inbox/autoClose:getPolicy': { summary: 'Read when quiet conversations close.' },
	'inbox/autoClose:savePolicy': { summary: 'Set when quiet conversations close.' },
	'inbox/sla/policy:getPolicy': { summary: 'Read the response time targets.' },
	'inbox/sla/policy:savePolicy': { summary: 'Set the response time targets and business hours.' },
	'inbox/sla/queries:getAnalytics': { summary: 'Read how fast conversations were answered.' },
};
