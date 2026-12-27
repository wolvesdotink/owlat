/**
 * The record the updater keeps of the `owlat` command's scripts it brought to
 * the running release (`<install dir>/.owlat-scripts.json`), so the updater
 * that writes it and the doctor that reads it agree on its shape.
 *
 * NODE-ONLY: uses `node:crypto`. Exposed via the `@owlat/shared/hostScripts`
 * subpath ONLY; it must never be re-exported from the `.` barrel, which has to
 * stay browser-safe.
 */

import { createHash } from 'node:crypto';

export const HOST_SCRIPTS_RECORD_FILE = '.owlat-scripts.json';

export interface HostScriptsRecord {
	/** The release whose scripts the updater last installed. */
	version: string;
	/**
	 * For each script, the sha256 of every release's copy this install has been
	 * offered, that of `version` last. A file on the host that matches one is a
	 * release's own copy; anything else was changed on the host.
	 */
	scripts: Record<string, string[]>;
}

const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;

export function scriptHash(content: Uint8Array): string {
	return createHash('sha256').update(content).digest('hex');
}

/** The record `text` holds, or null when it is not one. */
export function parseHostScriptsRecord(text: string): HostScriptsRecord | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const { version, scripts } = value as Record<string, unknown>;
	if (typeof version !== 'string' || typeof scripts !== 'object' || scripts === null) return null;
	const entries = Object.entries(scripts);
	const valid = entries.every(
		([name, hashes]) =>
			SCRIPT_NAME.test(name) &&
			Array.isArray(hashes) &&
			hashes.length > 0 &&
			hashes.every((hash) => typeof hash === 'string' && SHA256.test(hash))
	);
	return valid ? { version, scripts: Object.fromEntries(entries) } : null;
}
