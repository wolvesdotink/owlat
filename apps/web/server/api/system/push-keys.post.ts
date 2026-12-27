import { api } from '@owlat/api';
import { generateVapidKeyPair } from '@owlat/shared/setupSecrets';
import { requireOrgAdmin } from '~~/server/utils/requireOrgAdmin';
import { applyServerEnv, type ServerEnvOutcome } from '~~/server/utils/serverEnv';

/**
 * POST /api/system/push-keys: create the Web Push key pair on an install that
 * has none. New installs get one from setup.
 *
 * Never replaces a working pair: every subscribed device is bound to the
 * public key and would stop receiving notifications.
 */
export default defineEventHandler(async (event): Promise<ServerEnvOutcome> => {
	const client = await requireOrgAdmin(event);
	const { push } = await client.query(api.delivery.checklistAlertChannels.getChannels, {});
	if (push.isConfigured) return { ok: true, live: true };

	const { publicKey, privateKey } = generateVapidKeyPair();
	return applyServerEnv({ VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey });
});
