import type { AreaCatalog } from './types';

export const WORKSPACE_CATALOG: AreaCatalog = {
	'workspaces/settings:get': {
		summary:
			'Read the workspace settings: time zone, default sender, email theme, TLS and retention rules.',
	},
	'workspaces/settings:update': {
		summary: 'Change workspace settings. Only the fields you pass change.',
	},
	'workspaces/featureFlags:getFeatureFlags': { summary: 'Read which features are on.' },
	'workspaces/featureFlags:getFlagsConfigStatus': {
		summary: 'List the features that miss a requirement, and what each one misses.',
	},
	'workspaces/featureFlags:deliveryConfigured': {
		summary: 'Tell whether a delivery provider is set up.',
	},
	'workspaces/featureFlags:setFeatureFlag': { summary: 'Turn one feature on or off.' },
	'workspaces/featureFlags:setAllFeatureFlags': { summary: 'Turn several features on or off.' },
	'workspaces/featureFlags:setFeaturePack': {
		summary: 'Turn a pack of related features on or off.',
	},
	'workspaces/brandKitImport:importFromWebsite': {
		summary: 'Read colors, fonts and logos from a website as a proposal for the brand kit.',
		isReadOnly: true,
	},
	'workspaces/branding:get': { summary: 'Read the logo shown on public pages.' },
	'workspaces/branding:removeLogo': { summary: 'Remove the logo shown on public pages.' },
	'auth/membership:listMembers': {
		summary: 'List the members of the workspace with their user id, name, email and role.',
	},
	'auth/accessRequest:listPending': {
		summary: 'List the people who asked to join the workspace.',
	},
	'auth/accessRequest:resolve': {
		summary: 'Close a request to join. A person invites the member.',
	},
};
