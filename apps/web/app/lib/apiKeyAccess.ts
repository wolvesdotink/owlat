/**
 * What the "Create API key" dialog offers: a few purposes that stand for a set
 * of scopes, and every scope arranged by the thing it reaches.
 *
 * A scope missing here cannot be given to a key in the app, so a test compares
 * the table with the vocabulary in `apps/api/convex/auth/apiScopes.ts`. The
 * backend checks the scopes of a new key against that vocabulary itself.
 *
 * Pure: no Vue, no Nuxt.
 */

/** One toggle: a scope and its message keys under `…team.api.index`. */
export interface ApiAccessScope {
	scope: string;
	/** Key under `scopes`, for the full name and description. */
	key: string;
	/** Key under `form.verbs`, for the short label inside its row. */
	verb: 'read' | 'write' | 'publish' | 'send' | 'check' | 'set';
}

export interface ApiAccessRow {
	/** Key under `form.areas`. */
	key: string;
	scopes: readonly ApiAccessScope[];
}

export interface ApiAccessGroup {
	/** Key under `form.groups`. */
	key: string;
	rows: readonly ApiAccessRow[];
}

export const API_ACCESS_GROUPS: readonly ApiAccessGroup[] = [
	{
		key: 'content',
		rows: [
			{
				key: 'templates',
				scopes: [
					{ scope: 'templates:read', key: 'templatesRead', verb: 'read' },
					{ scope: 'templates:write', key: 'templatesWrite', verb: 'write' },
					{ scope: 'templates:publish', key: 'templatesPublish', verb: 'publish' },
				],
			},
			{
				key: 'campaigns',
				scopes: [
					{ scope: 'campaigns:read', key: 'campaignsRead', verb: 'read' },
					{ scope: 'campaigns:write', key: 'campaignsWrite', verb: 'write' },
				],
			},
			{
				key: 'media',
				scopes: [
					{ scope: 'media:read', key: 'mediaRead', verb: 'read' },
					{ scope: 'media:write', key: 'mediaWrite', verb: 'write' },
				],
			},
			{
				key: 'brandKit',
				scopes: [
					{ scope: 'brand-kit:read', key: 'brandKitRead', verb: 'read' },
					{ scope: 'brand-kit:write', key: 'brandKitWrite', verb: 'write' },
				],
			},
		],
	},
	{
		key: 'audience',
		rows: [
			{
				key: 'contacts',
				scopes: [
					{ scope: 'contacts:read', key: 'contactsRead', verb: 'read' },
					{ scope: 'contacts:write', key: 'contactsWrite', verb: 'write' },
				],
			},
			{
				key: 'topics',
				scopes: [
					{ scope: 'topics:read', key: 'topicsRead', verb: 'read' },
					{ scope: 'topics:write', key: 'topicsWrite', verb: 'write' },
				],
			},
			{ key: 'events', scopes: [{ scope: 'events:write', key: 'eventsWrite', verb: 'write' }] },
		],
	},
	{
		key: 'sending',
		rows: [
			{
				key: 'transactional',
				scopes: [{ scope: 'transactional:send', key: 'transactionalSend', verb: 'send' }],
			},
			{
				key: 'delivery',
				scopes: [
					{ scope: 'status:read', key: 'statusRead', verb: 'read' },
					{ scope: 'domains:verify', key: 'domainsVerify', verb: 'check' },
				],
			},
		],
	},
	{
		key: 'configuration',
		rows: [
			{
				key: 'workspaceSettings',
				scopes: [
					{ scope: 'workspace:read', key: 'workspaceSettingsRead', verb: 'read' },
					{ scope: 'workspace:write', key: 'workspaceSettingsWrite', verb: 'write' },
				],
			},
			{
				key: 'sendingSettings',
				scopes: [
					{ scope: 'delivery:read', key: 'sendingSettingsRead', verb: 'read' },
					{ scope: 'delivery:write', key: 'sendingSettingsWrite', verb: 'write' },
				],
			},
			{
				key: 'audienceSettings',
				scopes: [
					{ scope: 'audience:read', key: 'audienceSettingsRead', verb: 'read' },
					{ scope: 'audience:write', key: 'audienceSettingsWrite', verb: 'write' },
				],
			},
			{
				key: 'marketingSettings',
				scopes: [
					{ scope: 'marketing:read', key: 'marketingSettingsRead', verb: 'read' },
					{ scope: 'marketing:write', key: 'marketingSettingsWrite', verb: 'write' },
				],
			},
			{
				key: 'aiSettings',
				scopes: [
					{ scope: 'ai:read', key: 'aiSettingsRead', verb: 'read' },
					{ scope: 'ai:write', key: 'aiSettingsWrite', verb: 'write' },
				],
			},
			{
				key: 'integrations',
				scopes: [
					{ scope: 'integrations:read', key: 'integrationsRead', verb: 'read' },
					{ scope: 'integrations:write', key: 'integrationsWrite', verb: 'write' },
				],
			},
			{
				key: 'mailboxes',
				scopes: [
					{ scope: 'mailboxes:read', key: 'mailboxesRead', verb: 'read' },
					{ scope: 'mailboxes:write', key: 'mailboxesWrite', verb: 'write' },
				],
			},
			{
				key: 'teamInbox',
				scopes: [
					{ scope: 'inbox:read', key: 'teamInboxRead', verb: 'read' },
					{ scope: 'inbox:write', key: 'teamInboxWrite', verb: 'write' },
				],
			},
			{
				key: 'reports',
				scopes: [{ scope: 'reports:read', key: 'reportsRead', verb: 'read' }],
			},
			{
				key: 'system',
				scopes: [
					{ scope: 'system:read', key: 'systemRead', verb: 'read' },
					{ scope: 'system:write', key: 'systemWrite', verb: 'write' },
				],
			},
			{
				key: 'secrets',
				scopes: [{ scope: 'secrets:write', key: 'secretsWrite', verb: 'set' }],
			},
		],
	},
];

export type ApiKeyPurpose = 'agent' | 'manage' | 'send' | 'contacts' | 'custom';

/** The scopes each purpose gives. `custom` starts from what was chosen before it. */
export const API_KEY_PURPOSE_SCOPES: Readonly<
	Record<Exclude<ApiKeyPurpose, 'custom'>, readonly string[]>
> = {
	// Without `templates:publish`, so a person puts live what the agent wrote.
	agent: [
		'templates:read',
		'templates:write',
		'campaigns:read',
		'campaigns:write',
		'media:read',
		'media:write',
		'brand-kit:read',
		'topics:read',
	],
	manage: [
		'status:read',
		'domains:verify',
		'workspace:read',
		'workspace:write',
		'delivery:read',
		'delivery:write',
		'audience:read',
		'audience:write',
		'marketing:read',
		'marketing:write',
		'ai:read',
		'ai:write',
		'integrations:read',
		'integrations:write',
		'mailboxes:read',
		'mailboxes:write',
		'inbox:read',
		'inbox:write',
		'reports:read',
		'system:read',
		'system:write',
		'secrets:write',
	],
	send: ['transactional:send'],
	contacts: ['contacts:read', 'contacts:write', 'topics:read', 'topics:write'],
};

/** The rows `scopes` reaches, each with only the scopes that are in it. */
export function grantedAccess(scopes: readonly string[]): ApiAccessRow[] {
	return API_ACCESS_GROUPS.flatMap((group) => group.rows)
		.map((row) => ({ ...row, scopes: row.scopes.filter(({ scope }) => scopes.includes(scope)) }))
		.filter((row) => row.scopes.length > 0);
}
