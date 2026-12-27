/**
 * The environment variables an admin may set from the web app.
 *
 * The web app never writes `.env` itself on a standard install: it asks the
 * updater, which holds the install directory. Both ends check a request against
 * this one list, so neither can be talked into writing an unrelated variable
 * such as `INSTANCE_SECRET`. `.env` stays the only store, which is why a value
 * set here and one set with `owlat env` are the same value.
 *
 * Data only, and browser-safe: the forms ask it which variables they can offer.
 */
import { CORE_SEND_PROVIDER_CATALOG_ENTRIES, isOwnSendProviderKind } from './sendProviderCatalog';
import { OUTBOUND_IP_POOL_ENV_KEYS } from './outboundIpPools';
import { PROVIDER_ENV_KEYS } from './setupSendingPresets';

const RELAY_ENTRIES = CORE_SEND_PROVIDER_CATALOG_ENTRIES.filter(
	(entry) => !isOwnSendProviderKind(entry.kind)
);

/** What a relay cannot send without. Replaceable here, but never blanked. */
const RELAY_REQUIRED_KEYS: ReadonlySet<string> = new Set(
	RELAY_ENTRIES.flatMap((entry): readonly string[] => entry.requiredEnvVars)
);

/**
 * Variables the MTA reads from its container environment, so a change takes
 * effect only once compose recreates the container.
 */
const MTA_CONTAINER_KEYS: ReadonlySet<string> = new Set([
	...Object.values(OUTBOUND_IP_POOL_ENV_KEYS),
	'EHLO_HOSTNAMES',
	'OUTBOUND_TLS_MODE',
]);

/**
 * The own MTA's required variables are absent on purpose: the installer mints
 * them, and both sides of that connection have to change together.
 */
const SETTABLE_KEYS: ReadonlySet<string> = new Set([
	...RELAY_REQUIRED_KEYS,
	...RELAY_ENTRIES.flatMap((entry): readonly string[] => entry.optionalEnvVars ?? []),
	'SES_SNS_TOPIC_ARN',
	...Object.values(OUTBOUND_IP_POOL_ENV_KEYS),
	'EHLO_HOSTNAMES',
	'MTA_BIMI_LOGO_URL',
	'MTA_BIMI_VMC_URL',
	'MTA_DMARC_RUA',
	'GOOGLE_SAFE_BROWSING_API_KEY',
	'POSTHOG_API_KEY',
	'POSTHOG_HOST',
]);

/**
 * The `PLUGIN_` namespace, where bundled plugins keep their credentials. The
 * updater carries no plugin catalog, so the namespace is all it can check.
 */
const PLUGIN_KEY = /^PLUGIN_[A-Z0-9][A-Z0-9_]{0,120}$/;

export function isPluginEnvKey(key: string): boolean {
	return PLUGIN_KEY.test(key);
}

/** Whether a settings form may offer this variable. */
export function isServerSettingKey(key: string): boolean {
	return SETTABLE_KEYS.has(key) || isPluginEnvKey(key);
}

/**
 * Whether blanking this variable would disconnect a relay. That has its own
 * guarded path (the transport editor's typed confirmation), because mail may
 * still depend on the relay.
 */
export function disconnectsRelayWhenBlank(key: string): boolean {
	return RELAY_REQUIRED_KEYS.has(key);
}

/** Written by a web route of their own, never by a settings form. */
const ROUTE_OWNED_KEYS: ReadonlySet<string> = new Set([
	...PROVIDER_ENV_KEYS,
	'VAPID_PUBLIC_KEY',
	'VAPID_PRIVATE_KEY',
]);

/** Everything the updater writes for the web app. */
export function isWebWritableEnvKey(key: string): boolean {
	return isServerSettingKey(key) || ROUTE_OWNED_KEYS.has(key);
}

/** Whether the running MTA container has to be recreated to see this variable. */
export function isMtaContainerKey(key: string): boolean {
	return MTA_CONTAINER_KEYS.has(key);
}
