/**
 * The operations that write the server's environment. Only the web server can
 * do that (`apps/web/server/utils/serverEnv.ts`), so these name a route of the
 * web app instead of a function here. The route checks the caller's role again.
 */

import { CORE_SEND_PROVIDER_CATALOG_ENTRIES } from '@owlat/shared/sendProviderCatalog';
import { credentialFieldEnvVars } from '@owlat/shared/sendProviderCredentialFields';
import { isRecord } from '@owlat/shared/utils/guards';
import type { ValidatorJSON } from 'convex/values';
import { PROVIDER_ENV_KEYS } from '@owlat/shared/setupSendingPresets';
import type { ObjectValidator } from './arguments';
import type { AdminArea } from './operations';

export interface WebOperation {
	name: string;
	area: AdminArea;
	path: string;
	summary: string;
	args: ObjectValidator;
	secretArgs: readonly string[];
	/** Refuses arguments the route accepts from a person but not from an agent. */
	refuse?: (args: Record<string, unknown>) => string | null;
}

const text: ValidatorJSON = { type: 'string' };
const recordOf = (fieldType: ValidatorJSON): ValidatorJSON => ({
	type: 'record',
	keys: { type: 'string' },
	values: { fieldType, optional: false },
});
const required = (fieldType: ValidatorJSON) => ({ fieldType, optional: false });
const optional = (fieldType: ValidatorJSON) => ({ fieldType, optional: true });

const providerVariables = CORE_SEND_PROVIDER_CATALOG_ENTRIES.map((entry) => {
	const names = entry.credentialFields.flatMap((field) => credentialFieldEnvVars(field));
	return `${entry.kind} (${names.join(', ') || 'none'})`;
}).join('; ');

const TRANSPORT_VARIABLES: ReadonlySet<string> = new Set(PROVIDER_ENV_KEYS);

/**
 * A setting that says where a stored secret is sent may only change together
 * with that secret. Otherwise an agent could point it at a host of its own and
 * read the stored one there.
 */
function refuseRedirectedSecret(args: Record<string, unknown>): string | null {
	const values = isRecord(args['values']) ? args['values'] : {};
	const transport = Object.keys(values).find((name) => TRANSPORT_VARIABLES.has(name));
	if (transport) return `Change ${transport} with delivery.change_transport.`;
	if (values['POSTHOG_HOST'] && !values['POSTHOG_API_KEY']) {
		return 'Pass POSTHOG_API_KEY together with POSTHOG_HOST.';
	}
	return null;
}

export const WEB_OPERATIONS: readonly WebOperation[] = [
	{
		name: 'delivery.change_transport',
		area: 'delivery',
		path: '/api/delivery/apply-transport',
		summary: `Change the provider that sends mail. providerEnv holds EMAIL_PROVIDER, the variables of that provider and, to change it, DEFAULT_FROM_EMAIL and DEFAULT_FROM_NAME. A credential you leave out is deleted. Providers and the variables of each one: ${providerVariables}. Test the credentials first with delivery.test_transport, and confirm with delivery.status_actions.send_test after.`,
		args: {
			type: 'object',
			value: {
				providerEnv: required(recordOf(text)),
				relayRemovalConfirmation: optional(text),
			},
		},
		secretArgs: ['providerEnv'],
	},
	{
		name: 'delivery.test_transport',
		area: 'delivery',
		path: '/api/delivery/validate-transport',
		summary:
			'Test the credentials of a provider without storing them. Pass apiKey, or smtp for an SMTP relay.',
		args: {
			type: 'object',
			value: {
				provider: required(text),
				apiKey: optional(text),
				smtp: optional({
					type: 'object',
					value: {
						host: required(text),
						port: optional({ type: 'number' }),
						secure: optional({ type: 'boolean' }),
						username: required(text),
						password: required(text),
					},
				}),
			},
		},
		secretArgs: ['apiKey', 'smtp'],
	},
	{
		name: 'workspace.update_server_settings',
		area: 'workspace',
		path: '/api/system/server-settings',
		summary:
			'Set settings the server keeps as environment variables, such as GOOGLE_SAFE_BROWSING_API_KEY, POSTHOG_API_KEY, MTA_DMARC_RUA, IP_POOLS_TRANSACTIONAL, IP_POOLS_CAMPAIGN, EHLO_HOSTNAMES and the secrets of plugins (PLUGIN_...). An empty value removes one. Values are never shown.',
		args: { type: 'object', value: { values: required(recordOf(text)) } },
		secretArgs: ['values'],
		refuse: refuseRedirectedSecret,
	},
	{
		name: 'workspace.create_push_keys',
		area: 'workspace',
		path: '/api/system/push-keys',
		summary: 'Create the key pair for push notifications if this server has none.',
		args: { type: 'object', value: {} },
		secretArgs: [],
	},
	{
		name: 'system.apply_feature_services',
		area: 'system',
		path: '/api/system/apply-profiles',
		summary:
			'Start and stop the background services the features need. Pass the flags from workspaces.feature_flags.get_feature_flags. The server can be unreachable for a moment.',
		args: { type: 'object', value: { flags: required(recordOf({ type: 'boolean' })) } },
		secretArgs: [],
	},
];
