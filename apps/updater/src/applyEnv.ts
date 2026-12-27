/**
 * POST /apply-env: set the variables an admin entered in the web app.
 *
 * The web container has no access to the install directory, so this is how a
 * value typed into a settings form reaches `.env` and the Convex deployment.
 * Which variables may be written is `isWebWritableEnvKey`'s list; the web
 * server has checked the session, this checks the keys again.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { applyEnvChange } from '@owlat/shared/applyEnvChange';
import { isWebWritableEnvKey } from '@owlat/shared/serverSettings';
import { parserDecoder } from '@owlat/worker-protocol/decodeJson';
import { exec, json, OWLAT_DIR, requireAuth } from './http.js';
import { readJsonBody } from './jsonBody.js';
import { readApplyEnvBody } from './requestBodies.js';
import { composeArgv, recoverStackAfterFailedUp, servicesToRecreate } from './rollout.js';
import { isRateLimited } from './security.js';

/** Convex's admin API on the stack's own network, the same in every compose file. */
const CONVEX_ADMIN_URL = 'http://convex:3210';

/** Bounded, because the rollout lock is held while Convex answers. */
const fetchBounded: typeof fetch = (input, init) =>
	fetch(input, { ...init, signal: AbortSignal.timeout(30_000) });

export async function handleApplyEnv(req: IncomingMessage, res: ServerResponse) {
	if (!requireAuth(req, res)) return;
	if (isRateLimited('apply-env', 10, 60_000)) {
		return json(res, 429, { error: 'Too many settings changes. Try again in a minute.' });
	}

	const body = await readJsonBody(
		req,
		res,
		parserDecoder(readApplyEnvBody, 'Missing or invalid "changes"')
	);
	if (!body) return;
	const { changes } = body;
	const refused = Object.keys(changes).find((key) => !isWebWritableEnvKey(key));
	if (refused !== undefined) {
		return json(res, 400, { error: `${refused} cannot be set from the web app` });
	}

	const envPath = join(OWLAT_DIR, '.env');
	// Writing a new file here would leave an install without its secrets.
	if (!existsSync(envPath)) return json(res, 500, { error: `${envPath} does not exist` });

	const result = await applyEnvChange({
		envPath,
		adminUrl: CONVEX_ADMIN_URL,
		changes,
		fetchImpl: fetchBounded,
	});
	if (!result.ok) {
		return json(res, result.stage === 'refused' ? 400 : 500, { error: result.reason });
	}

	const answer = { success: true, live: result.live, notSaved: result.notSaved };
	if (!result.mtaChanged) return json(res, 200, answer);

	// The setting is saved from here on, so a mail server that could not be
	// recreated is part of a successful answer, not a failed save.
	json(res, 200, (await recreateMta()) ? answer : { ...answer, mtaPending: true });
}

/** Whether the MTA runs with the saved settings (or is not part of this install). */
async function recreateMta(): Promise<boolean> {
	// Asked of compose, because naming a service on the `up` command line starts
	// it even when its profile is off.
	const plan = await servicesToRecreate();
	if (plan.error) {
		console.error('[apply-env] could not list the services:', plan.error);
		return false;
	}
	if (!plan.services.includes('mta')) return true;

	const up = await exec('docker', [...(await composeArgv()), 'up', '-d', 'mta'], OWLAT_DIR);
	if (up.ok) return true;
	console.error('[apply-env] `up -d mta` failed:', up.stderr);
	const recovery = await recoverStackAfterFailedUp(['mta']);
	if (!recovery.ok) console.error('[apply-env] recovery failed:', recovery.stderr);
	return false;
}
