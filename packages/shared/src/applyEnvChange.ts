/**
 * Change a few variables on a running install: push the ones Convex functions
 * read into the deployment, then save them all to `.env`.
 *
 * NODE-ONLY. The updater runs this on a standard install, where only it can see
 * `.env`; the web server runs it where the install directory is mounted into it
 * (first-run setup, a source checkout).
 */
import { isConvexRuntimeEnvKey, pushConvexRuntimeEnv } from './convexRuntimeEnv';
import { sealRelayPasswordForBackup } from './envBackupBox';
import { projectCanonicalMtaRuntimeEnv } from './outboundIdentity';
import { isOutboundIpPoolKey, parseOutboundIpPools } from './outboundIpPools';
import { isMtaContainerKey } from './serverSettings';
import { readEnvFile, writeEnvFile } from './setupEnv';

export type EnvChangeResult =
	/** Nothing was changed anywhere. `refused`: the mail server would not start with it. */
	| { ok: false; stage: 'refused' | 'push' | 'write'; reason: string }
	| {
			ok: true;
			/** The deployment has the new values. False without an admin key in `.env`. */
			live: boolean;
			/** Set when a variable the MTA container reads has a new value. */
			mtaChanged?: true;
			/** Set when the deployment has the values but `.env` could not be written. */
			notSaved?: string;
	  };

export interface EnvChange {
	envPath: string;
	/** The Convex admin API, or how to derive it from the `.env` just read. */
	adminUrl: string | ((env: Readonly<Record<string, string>>) => string);
	/** Variable to new value. An empty value removes the variable. */
	changes: Readonly<Record<string, string>>;
	fetchImpl?: typeof fetch;
}

export async function applyEnvChange(change: EnvChange): Promise<EnvChangeResult> {
	const { envPath, changes } = change;
	let existing: Record<string, string>;
	try {
		existing = await readEnvFile(envPath);
	} catch (err) {
		// Written over an unreadable file, the changes would be all that is left of it.
		return { ok: false, stage: 'write', reason: (err as Error).message };
	}

	const merged = { ...existing };
	for (const [key, value] of Object.entries(changes)) {
		if (value === '') delete merged[key];
		else merged[key] = value;
	}

	const runtime = Object.entries(changes).filter(([key]) => isConvexRuntimeEnvKey(key));
	if (Object.keys(changes).some(isOutboundIpPoolKey)) {
		// Checked against the merged file, because only `.env` says whether IPv6 is on.
		try {
			parseOutboundIpPools(merged);
		} catch (err) {
			return { ok: false, stage: 'refused', reason: (err as Error).message };
		}
		// Convex reads both pools as one list, for the SPF record it hands out.
		runtime.push(['MTA_IP_POOLS', projectCanonicalMtaRuntimeEnv(merged)['MTA_IP_POOLS'] ?? '']);
	}
	const mtaChanged = Object.entries(changes).some(
		([key, value]) => isMtaContainerKey(key) && value !== (existing[key] ?? '')
	);
	const adminKey = existing['CONVEX_ADMIN_KEY'];
	const live = runtime.length === 0 || Boolean(adminKey);

	// Pushed first, so a refused push leaves `.env` untouched and a retry is safe.
	if (runtime.length > 0 && adminKey) {
		const adminUrl =
			typeof change.adminUrl === 'string' ? change.adminUrl : change.adminUrl(existing);
		try {
			await pushConvexRuntimeEnv(adminUrl, adminKey, runtime, change.fetchImpl);
		} catch (err) {
			return { ok: false, stage: 'push', reason: (err as Error).message };
		}
	}

	try {
		await writeEnvFile(envPath, sealRelayPasswordForBackup(merged));
	} catch (err) {
		const reason = (err as Error).message;
		if (runtime.length > 0 && live) return { ok: true, live, notSaved: reason };
		return { ok: false, stage: 'write', reason };
	}
	return { ok: true, live, ...(mtaChanged ? { mtaChanged } : {}) };
}
