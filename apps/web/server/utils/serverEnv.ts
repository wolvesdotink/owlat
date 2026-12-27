import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyEnvChange } from '@owlat/shared/applyEnvChange';
import { deriveConvexAdminUrl } from '@owlat/shared/convexRuntimeEnv';
import { callUpdater } from './updater';
import { decodeUpdaterReport } from './updaterResponses';

const OWLAT_DIR = process.env['OWLAT_DIR'] || '/opt/owlat';

export type ServerEnvOutcome =
	| {
			ok: false;
			/**
			 * `unavailable`: no way to write this server's `.env` from here, so the
			 * operator has to. `busy`: the updater is applying something else.
			 */
			reason: 'unavailable' | 'busy' | 'failed';
			detail: string;
	  }
	| {
			ok: true;
			/** False when the values are saved but need `owlat apply` to take effect. */
			live: boolean;
			/** Set when the running MTA container still has the old values. */
			mtaPending?: true;
			/** Set when the values are live but could not be saved to `.env`. */
			notSaved?: string;
	  };

function convexAdminUrl(env: Readonly<Record<string, string>>): string {
	return deriveConvexAdminUrl(
		(
			process.env['CONVEX_SITE_URL'] ||
			process.env['NUXT_PUBLIC_CONVEX_SITE_URL'] ||
			env['CONVEX_SITE_URL'] ||
			'http://localhost:3211'
		).replace(/\/+$/, '')
	);
}

/** Where the install directory is mounted into this process: write it directly. */
async function applyLocally(
	envPath: string,
	changes: Readonly<Record<string, string>>
): Promise<ServerEnvOutcome> {
	const result = await applyEnvChange({ envPath, adminUrl: convexAdminUrl, changes });
	if (!result.ok) {
		return {
			ok: false,
			reason: 'failed',
			detail:
				result.stage === 'write' ? `could not write ${envPath} (${result.reason})` : result.reason,
		};
	}
	return {
		ok: true,
		live: result.live,
		// Only the updater can recreate the container.
		...(result.mtaChanged ? { mtaPending: true as const } : {}),
		...(result.notSaved === undefined ? {} : { notSaved: result.notSaved }),
	};
}

async function applyThroughUpdater(
	instanceSecret: string,
	changes: Readonly<Record<string, string>>
): Promise<ServerEnvOutcome> {
	let response: Response;
	try {
		response = await callUpdater('/apply-env', instanceSecret, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ changes }),
			// Recreating the MTA waits for it to stop, and a failed start is retried.
			signal: AbortSignal.timeout(5 * 60_000),
		});
	} catch (err) {
		// A timeout may have happened after the write, so it is not "unavailable".
		const isTimeout = err instanceof Error && err.name === 'TimeoutError';
		return {
			ok: false,
			reason: isTimeout ? 'failed' : 'unavailable',
			detail: err instanceof Error ? err.message : 'Could not reach the updater',
		};
	}
	const report = decodeUpdaterReport(await response.json().catch(() => null)) ?? {};
	if (response.ok) {
		const notSaved = report['notSaved'];
		return {
			ok: true,
			live: report['live'] !== false,
			...(report['mtaPending'] === true ? { mtaPending: true as const } : {}),
			...(typeof notSaved === 'string' ? { notSaved } : {}),
		};
	}
	return {
		ok: false,
		// 404: an updater from before this route existed.
		reason: response.status === 404 ? 'unavailable' : response.status === 409 ? 'busy' : 'failed',
		detail: report.error ?? `The updater answered ${response.status}`,
	};
}

/**
 * Set variables on the running instance: live in the Convex deployment and
 * saved to `.env`. An empty value removes a variable. Callers have checked the
 * session and which variables it may set.
 *
 * The web container of a standard install does not see `.env`; the updater
 * does, so the request goes there unless the file is mounted here.
 */
export async function applyServerEnv(
	changes: Readonly<Record<string, string>>
): Promise<ServerEnvOutcome> {
	const envPath = resolve(OWLAT_DIR, '.env');
	const instanceSecret = process.env['INSTANCE_SECRET'];
	if (existsSync(envPath)) return applyLocally(envPath, changes);
	if (!instanceSecret) {
		return { ok: false, reason: 'unavailable', detail: `${envPath} does not exist` };
	}
	return applyThroughUpdater(instanceSecret, changes);
}
