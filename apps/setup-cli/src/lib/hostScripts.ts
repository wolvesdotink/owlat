/**
 * Doctor's `version.scripts` findings: whether the `owlat` command in the
 * install directory and the scripts it calls are the running release's. The
 * updater brings them there when it starts and records what the release ships
 * (apps/updater/src/hostScripts.ts); this compares the files with that record.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	HOST_SCRIPTS_RECORD_FILE,
	parseHostScriptsRecord,
	scriptHash,
} from '@owlat/shared/hostScripts';
import type { DoctorFinding } from './doctorReport';
import { doctorText, trusted } from './doctorText';

/**
 * Empty when there is nothing to compare: no record (no updater of a release
 * that keeps one has started here), or one for another release than `.env`
 * pins, which a rollback leaves until the updater is recreated.
 */
export async function evaluateHostScripts(
	owlatDir: string,
	configuredVersion: string
): Promise<DoctorFinding[]> {
	const text = await readFile(join(owlatDir, HOST_SCRIPTS_RECORD_FILE), 'utf-8').catch(() => '');
	const record = parseHostScriptsRecord(text);
	if (!record || record.version !== configuredVersion) return [];

	const differing: string[] = [];
	for (const [name, hashes] of Object.entries(record.scripts)) {
		const content = await readFile(join(owlatDir, 'scripts', name)).catch(() => null);
		if (!content || scriptHash(content) !== hashes.at(-1)) differing.push(name);
	}
	if (differing.length === 0) {
		return [
			{
				check: 'version.scripts',
				ok: true,
				message: doctorText`The owlat command and its scripts are the ones of ${configuredVersion}`,
			},
		];
	}
	return differing.map((name) => ({
		check: 'version.scripts',
		subject: name,
		ok: false,
		message: doctorText`scripts/${trusted(name)} is not the one of ${configuredVersion}. An update keeps a script that was changed on this server; \`owlat logs updater\` says if it could not be written. To take the release's own, run in the install directory: \`docker compose cp updater:/app/owlat-scripts/${trusted(name)} scripts/${trusted(name)}\``,
	}));
}
