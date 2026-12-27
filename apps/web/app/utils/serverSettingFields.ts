import { secretEnvKeys, credentialFieldsFor } from '~/composables/setupWizardCredentials';
import { COMPOSED_SEND_PROVIDER_CATALOG_ENTRIES } from '~/utils/composedSendProviderCatalog';

export interface ServerSettingField {
	/** An i18n key, or plain text from a plugin. Absent: show the variable name. */
	readonly label?: string;
	readonly placeholder?: string;
	readonly isSecret: boolean;
}

const K = 'shared.serverSettings.fields';
const SIGNING_KEY: ServerSettingField = { label: `${K}.webhookKey`, isSecret: true };

/** The settable variables that no provider's credential form describes. */
const FIELDS: Readonly<Record<string, ServerSettingField>> = {
	MANDRILL_WEBHOOK_KEY: SIGNING_KEY,
	RESEND_WEBHOOK_SECRET: SIGNING_KEY,
	EMAILIT_WEBHOOK_SECRET: SIGNING_KEY,
	SES_SNS_TOPIC_ARN: {
		label: `${K}.snsTopicArn`,
		placeholder: 'arn:aws:sns:eu-central-1:123456789012:owlat-ses-feedback',
		isSecret: false,
	},
	SES_CONFIGURATION_SET: { label: `${K}.sesConfigurationSet`, isSecret: false },
	MTA_BIMI_LOGO_URL: {
		label: `${K}.bimiLogo`,
		placeholder: 'https://example.com/logo.svg',
		isSecret: false,
	},
	MTA_BIMI_VMC_URL: {
		label: `${K}.bimiVmc`,
		placeholder: 'https://example.com/vmc.pem',
		isSecret: false,
	},
	MTA_DMARC_RUA: {
		label: `${K}.dmarcRua`,
		placeholder: 'dmarc@example.com',
		isSecret: false,
	},
	GOOGLE_SAFE_BROWSING_API_KEY: { label: `${K}.safeBrowsingKey`, isSecret: true },
	POSTHOG_API_KEY: { label: `${K}.posthogKey`, isSecret: true },
	POSTHOG_HOST: {
		label: `${K}.posthogHost`,
		placeholder: 'https://eu.i.posthog.com',
		isSecret: false,
	},
};

/** How a settings form asks for one environment variable. */
export function serverSettingField(variable: string): ServerSettingField {
	const known = Object.hasOwn(FIELDS, variable) ? FIELDS[variable] : undefined;
	if (known) return known;
	for (const { kind } of COMPOSED_SEND_PROVIDER_CATALOG_ENTRIES) {
		const field = credentialFieldsFor(kind).find(({ envVar }) => envVar === variable);
		if (!field) continue;
		return {
			label: field.label,
			...('placeholder' in field ? { placeholder: field.placeholder } : {}),
			isSecret: secretEnvKeys([kind]).includes(variable),
		};
	}
	// Masked unless known to be harmless.
	return { isSecret: true };
}
