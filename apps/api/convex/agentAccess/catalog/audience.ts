import type { AreaCatalog } from './types';

export const AUDIENCE_CATALOG: AreaCatalog = {
	'contacts/properties:listByOrganization': { summary: 'List the contact properties.' },
	'contacts/properties:create': { summary: 'Create a contact property.' },
	'contacts/properties:update': { summary: 'Rename a contact property.' },
	'contacts/properties:remove': {
		summary: 'Delete a contact property and its value on every contact.',
	},
	'contacts/propertyValues:countByProperty': {
		summary: 'Count the contacts that have a value for a property.',
	},
	'contacts/propertyValues:bulkSet': { summary: 'Set several property values of one contact.' },
	'contacts/propertyValues:remove': { summary: 'Remove a property value from a contact.' },
	'contacts/contacts:importBatch': { summary: 'Import a batch of contacts.' },
	'contacts/contacts:bulkDelete': { summary: 'Delete up to 100 contacts.' },
	'contacts/contacts:updateNotes': { summary: 'Set the shared note of a contact.' },
	'contacts/mailDomains:checkMailDomains': {
		summary: 'Check whether the domains of email addresses can receive mail.',
		isReadOnly: true,
	},
	'contacts/identities:listByContact': { summary: 'List the addresses and channels of a contact.' },
	'contacts/identities:getMergeSuggestions': {
		summary: 'List contacts that may be the same person.',
	},
	'contacts/identities:addIdentity': { summary: 'Add an address or channel to a contact.' },
	'contacts/identities:removeIdentity': { summary: 'Remove an address or channel from a contact.' },
	'contacts/identities:mergeContacts': {
		summary: 'Merge two contacts into one. This cannot be undone.',
	},
	'contacts/relationships:listByContact': {
		summary: 'List how a contact relates to other contacts.',
	},
	'contacts/relationships:create': { summary: 'Record how two contacts relate.' },
	'contacts/relationships:remove': { summary: 'Delete a relationship between contacts.' },
	'contacts/activities:listByContact': { summary: 'List the activity of a contact.' },
	'contacts/sunset:getSunsetPolicies': {
		summary: 'Read when contacts who stopped engaging are suppressed.',
	},
	'contacts/sunset:setSunsetPolicy': {
		summary: 'Set when contacts who stopped engaging are suppressed.',
	},
	'contacts/sunset:listSunsetStage': { summary: 'List the contacts in one stage of that policy.' },
	'contacts/sunset:restoreSunsetContact': {
		summary: 'Restore a contact that was suppressed for not engaging.',
	},
	'contacts/sunset:setSunsetContactExemption': {
		summary: 'Exempt a contact from that policy, or end the exemption.',
	},
	'contacts/sunset:confirmSunsetClock': {
		summary: 'Confirm that the server clock is right, so the policy runs again.',
	},
	'topics/topics:get': { summary: 'Read a topic.' },
	'topics/topics:create': { summary: 'Create a topic people can subscribe to.' },
	'topics/topics:update': { summary: 'Change a topic.' },
	'topics/topics:remove': { summary: 'Delete a topic and its subscriptions.' },
	'topics/topics:getContacts': { summary: 'List the contacts of a topic.' },
	'topics/bulk:addContacts': { summary: 'Add several contacts to a topic.' },
	'topics/bulk:removeContacts': { summary: 'Remove several contacts from a topic.' },
	'segments/segments:list': { summary: 'List the segments.' },
	'segments/segments:get': { summary: 'Read a segment and its filters.' },
	'segments/segments:create': { summary: 'Create a segment from filters.' },
	'segments/segments:update': { summary: 'Change a segment.' },
	'segments/segments:remove': { summary: 'Delete a segment.' },
	'segments/segments:countMatchingContacts': {
		summary: 'Count the contacts that match filters.',
		isReadOnly: true,
	},
	'segments/segments:listMembers': { summary: 'List the contacts in a segment.' },
	'forms/endpoints:listByTeam': { summary: 'List the sign-up forms.' },
	'forms/endpoints:create': { summary: 'Create a sign-up form.' },
	'forms/endpoints:update': { summary: 'Change a sign-up form.' },
	'forms/endpoints:remove': { summary: 'Delete a sign-up form and its submissions.' },
	'forms/endpoints:getSubmissions': { summary: 'List the recent submissions of a form.' },
	'blockedEmails/blocklist:listByTeam': { summary: 'List the blocked email addresses.' },
	'blockedEmails/blocklist:getByEmail': { summary: 'Read whether and why an address is blocked.' },
	'blockedEmails/blocklist:getCountsByReason': {
		summary: 'Count the blocked addresses by reason.',
	},
	'blockedEmails/blocklist:listProviderProvenance': {
		summary: 'List which provider reported a blocked address.',
	},
	'blockedEmails/blocklist:add': { summary: 'Block an email address.' },
	'blockedEmails/blocklist:bulkAdd': { summary: 'Block several email addresses.' },
	'blockedEmails/blocklist:remove': { summary: 'Unblock an email address.' },
};
