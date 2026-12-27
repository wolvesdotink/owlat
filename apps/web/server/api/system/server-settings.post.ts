import { v } from 'convex/values';
import { isPluginSecretEnvVar } from '@owlat/plugin-kit';
import { parseCanonicalEhloHostnames } from '@owlat/shared/outboundIdentity';
import { OUTBOUND_IP_POOL_ENV_KEYS } from '@owlat/shared/outboundIpPools';
import {
	disconnectsRelayWhenBlank,
	isMtaContainerKey,
	isPluginEnvKey,
	isServerSettingKey,
} from '@owlat/shared/serverSettings';
import { readJsonBody } from '~~/server/utils/jsonBody';
import { requirePlatformAdmin } from '~~/server/utils/requireAdmin';
import { requireOrgAdmin } from '~~/server/utils/requireOrgAdmin';
import { applyServerEnv, type ServerEnvOutcome } from '~~/server/utils/serverEnv';

/**
 * POST /api/system/server-settings: save values an admin typed into a settings
 * form that the instance keeps as environment variables. An empty value
 * removes the variable.
 *
 * Needs the `organization:manage` floor, like the transport editor, and
 * platform admin for a variable that restarts a container, like Apply &
 * restart. No value is ever returned.
 */
const settingsBody = v.object({ values: v.record(v.string(), v.string()) });

export default defineEventHandler(async (event): Promise<ServerEnvOutcome> => {
	await requireOrgAdmin(event);
	const { values } = await readJsonBody(event, settingsBody);

	const keys = Object.keys(values);
	if (keys.length === 0) throw createError({ statusCode: 400, message: 'No values to save' });
	for (const key of keys) {
		if (!isServerSettingKey(key) || (isPluginEnvKey(key) && !isPluginSecretEnvVar(key))) {
			throw createError({ statusCode: 400, message: `${key} cannot be set from the web app` });
		}
		const value = values[key] ?? '';
		// oxlint-disable-next-line no-control-regex -- a line break would add a `.env` line
		if (/[\r\n\x00]/.test(value)) {
			throw createError({ statusCode: 400, message: `${key} must be a single line` });
		}
		if (value === '' && disconnectsRelayWhenBlank(key)) {
			throw createError({
				statusCode: 400,
				message: `${key} cannot be removed here. Change the delivery provider instead.`,
			});
		}
	}
	// The MTA refuses to start on a map it cannot parse.
	const ehloHostnames = values['EHLO_HOSTNAMES'];
	if (ehloHostnames) {
		try {
			parseCanonicalEhloHostnames(ehloHostnames);
		} catch (err) {
			throw createError({ statusCode: 400, message: (err as Error).message });
		}
	}
	// Blank would remove the variable, and compose would then send from its placeholder.
	for (const key of Object.values(OUTBOUND_IP_POOL_ENV_KEYS)) {
		if (values[key]?.trim() === '') {
			throw createError({ statusCode: 400, message: `${key} must contain at least one IP` });
		}
	}
	if (keys.some(isMtaContainerKey)) await requirePlatformAdmin(event);

	return applyServerEnv(values);
});
