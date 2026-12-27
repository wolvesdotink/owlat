import { describe, expect, it } from 'vitest';
import { isConvexRuntimeEnvKey } from '../convexRuntimeEnv';
import {
	CORE_SEND_PROVIDER_CATALOG_ENTRIES,
	coreSendProviderCatalogEntry,
	isOwnSendProviderKind,
} from '../sendProviderCatalog';
import {
	disconnectsRelayWhenBlank,
	isMtaContainerKey,
	isServerSettingKey,
	isWebWritableEnvKey,
} from '../serverSettings';

const relays = CORE_SEND_PROVIDER_CATALOG_ENTRIES.filter(
	({ kind }) => !isOwnSendProviderKind(kind)
);

describe('what the web app may write to .env', () => {
	it.each([
		'INSTANCE_SECRET',
		'CONVEX_ADMIN_KEY',
		'COMPOSE_PROFILES',
		'OWLAT_VERSION',
		'REDIS_PASSWORD',
		'MTA_API_KEY',
		'PLUGIN_',
		'XPLUGIN_KEY',
		'PLUGIN_KEY\nINSTANCE_SECRET',
	])('refuses %j in a settings form', (key) => {
		expect(isServerSettingKey(key)).toBe(false);
	});

	it.each(['INSTANCE_SECRET', 'CONVEX_ADMIN_KEY', 'COMPOSE_PROFILES', 'OWLAT_VERSION'])(
		'refuses %s to every web route',
		(key) => {
			expect(isWebWritableEnvKey(key)).toBe(false);
		}
	);

	it.each(relays)('takes every credential the $kind form asks for', (entry) => {
		const asked = entry.credentialFields.flatMap((field) =>
			field.kind === 'host-port'
				? [field.envVar, field.portEnvVar, field.secureEnvVar]
				: [field.envVar]
		);
		const signingKey = coreSendProviderCatalogEntry(entry.kind)?.providerFeedback?.signingKeyEnvVar;
		for (const key of [...asked, ...(signingKey ? [signingKey] : [])]) {
			expect(isServerSettingKey(key), key).toBe(true);
		}
		expect(entry.requiredEnvVars.every(disconnectsRelayWhenBlank)).toBe(true);
	});

	it('reaches a process with every variable it takes', () => {
		// A variable neither Convex nor the MTA container reads would be saved to no effect.
		const taken = [
			...relays.flatMap((entry) => [...entry.requiredEnvVars, ...(entry.optionalEnvVars ?? [])]),
			'SES_SNS_TOPIC_ARN',
			'EHLO_HOSTNAMES',
			'IP_POOLS_TRANSACTIONAL',
			'IP_POOLS_CAMPAIGN',
			'MTA_BIMI_LOGO_URL',
			'MTA_BIMI_VMC_URL',
			'MTA_DMARC_RUA',
			'GOOGLE_SAFE_BROWSING_API_KEY',
			'POSTHOG_API_KEY',
			'POSTHOG_HOST',
		];
		for (const key of taken) {
			expect(isServerSettingKey(key), key).toBe(true);
			expect(isConvexRuntimeEnvKey(key) || isMtaContainerKey(key), key).toBe(true);
		}
	});
});
