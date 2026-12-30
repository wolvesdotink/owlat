import type { AreaCatalog } from './types';

export const INTEGRATIONS_CATALOG: AreaCatalog = {
	'webhooks/endpoints:listByOrganization': {
		summary: 'List the webhooks. Only the origin of each address is shown.',
		hidesUrls: true,
	},
	'webhooks/endpoints:create': {
		summary:
			'Create a webhook. Its signing secret is not shown: a person creates a new one in Owlat and stores it at the receiver.',
		hidesUrls: true,
	},
	'webhooks/endpoints:update': { summary: 'Change a webhook.', hidesUrls: true },
	'webhooks/endpoints:toggle': { summary: 'Turn a webhook on or off.', hidesUrls: true },
	'webhooks/endpoints:remove': { summary: 'Delete a webhook and its delivery logs.' },
	'webhooks/endpoints:sendTestWebhook': {
		summary: 'Send a test event to a webhook.',
		hidesUrls: true,
	},
	'webhooks/endpoints:listDeliveryLogs': {
		summary: 'List the deliveries of a webhook.',
		hidesUrls: true,
	},
	'webhooks/endpoints:getDeliveryLog': {
		summary: 'Read one delivery of a webhook.',
		hidesUrls: true,
	},
	'webhooks/endpoints:getDeliveryStats': {
		summary: 'Count the deliveries of a webhook by result.',
	},
	'connectedApps/queries:listByTeam': {
		summary: 'List the connected apps. Only the origin of each address is shown.',
		hidesUrls: true,
	},
	'connectedApps/actions:register': {
		summary:
			'Connect an app. Its secret is not shown: a person rotates it in Owlat and stores it at the app.',
		hidesUrls: true,
	},
	'connectedApps/actions:testConnection': {
		summary: 'Test whether a connected app answers.',
		isReadOnly: true,
		hidesUrls: true,
	},
	'connectedApps/mutations:enable': { summary: 'Turn a connected app on.' },
	'connectedApps/mutations:disable': { summary: 'Turn a connected app off.' },
	'connectedApps/mutations:revoke': { summary: 'Revoke a connected app and its API keys.' },
	'connectedApps/mutations:remove': { summary: 'Delete a connected app.' },
	'channels/config:getChannelConfigs': {
		summary: 'List the chat, SMS and WhatsApp channels and which credentials are stored.',
	},
	'channels/config:updateChannelConfig': {
		summary:
			'Set up a channel. config is a JSON object as text with the credentials; a field you leave out keeps its stored value.',
		secretArgs: ['config'],
	},
	'integrationImports/walker:startIntegrationImport': {
		summary: 'Import contacts from Mailchimp, Stripe or Mandrill.',
		secretArgs: ['config'],
	},
	'integrationImports/walker:getImportProgress': {
		summary: 'Read the progress of the contact import.',
	},
	'integrationImports/walker:cancelImport': { summary: 'Cancel a running contact import.' },
	'plugins/settings:getPluginSettingsOverview': {
		summary: 'List the installed plugins with their settings. Secrets are never shown.',
	},
	'plugins/settings:setPluginSettings': { summary: 'Change the settings of a plugin.' },
	'plugins/settings:resetPluginSettings': { summary: 'Reset the settings of a plugin.' },
};
