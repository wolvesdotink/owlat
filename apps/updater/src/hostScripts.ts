/**
 * The `owlat` command and the scripts it calls, brought to the running release.
 *
 * They live in `<install dir>/scripts`, where the installer's checkout put
 * them, and `/usr/local/bin/owlat` links there. This image carries the
 * release's own copies (Dockerfile), so they come from the image the rollout
 * already pulled and verified, not from another download.
 *
 * It runs once, when the updater starts. A rollout replaces the updater last,
 * after the point where the release could still be rolled back automatically,
 * and it is the previous release's updater that performs a rollout: a step of
 * the rollout itself would install the previous release's scripts, and would
 * not exist at all on the first update to a release that has this module.
 *
 * The scripts follow the updater that runs. `owlat rollback` leaves both where
 * they are: the newer `owlat` works with an older stack (it asks the setup
 * image what it can do), while going back could take away the very rollback
 * command. An updater recreated at the older release brings its own scripts.
 *
 * Nobody's edit is overwritten: a file is replaced only while it is byte for
 * byte a release's own copy. Nothing here is fatal; what could not be renewed
 * is logged, and `owlat doctor` compares the files with the record.
 */
import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorMessage } from '@owlat/shared';
import {
	HOST_SCRIPTS_RECORD_FILE,
	parseHostScriptsRecord,
	scriptHash,
	type HostScriptsRecord,
} from '@owlat/shared/hostScripts';
import { isReleaseVersion } from '@owlat/shared/installVersionRecord';
import { OWLAT_DIR } from './http.js';
import { UNRECORDED_RELEASE_SCRIPTS } from './releasedScripts.js';
import { unfinishedRollback } from './rollback.js';
import { pinnedVersion } from './versionRecord.js';

/** Beside `dist/` in the image; its file listing is the set of scripts. */
const SHIPPED_DIR = fileURLToPath(new URL('../owlat-scripts', import.meta.url));

/** The command itself; the other scripts are only reached through it. */
const COMMAND = 'owlat';

interface ShippedScript {
	name: string;
	content: Buffer;
	hash: string;
	mode: number;
}

interface Attributes {
	mode: number;
	uid: number;
	gid: number;
}

export interface HostScriptsRenewal {
	renewed: string[];
	warnings: string[];
}

const statOrNull = (path: string): Promise<Stats | null> =>
	lstat(path).catch((err: NodeJS.ErrnoException) => {
		if (err.code === 'ENOENT') return null;
		throw err;
	});

/**
 * Replace `path` through a new file beside it and a rename, so a shell that is
 * running the old script keeps reading the old one, and a symlink at `path` is
 * replaced rather than followed. The updater has no capability to give a file
 * away, so an owner it cannot keep is an error, with the old file untouched.
 */
async function replaceFile(path: string, content: string | Buffer, keep: Attributes) {
	const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
	const handle = await open(temp, 'wx', 0o600);
	try {
		try {
			await handle.writeFile(content);
			await handle.chmod(keep.mode & 0o777);
			const { uid, gid } = await handle.stat();
			if (uid !== keep.uid || gid !== keep.gid) await handle.chown(keep.uid, keep.gid);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, path);
	} catch (err) {
		await rm(temp, { force: true }).catch(() => {});
		throw err;
	}
}

/** The hash of the regular file at `path`, which must not be a symlink. */
async function hashOf(path: string): Promise<string> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		return scriptHash(await handle.readFile());
	} finally {
		await handle.close();
	}
}

/** This image's scripts, the command last: it must never call one not there yet. */
async function readShipped(dir: string): Promise<ShippedScript[]> {
	const names = (await readdir(dir)).sort();
	names.sort((a, b) => Number(a === COMMAND) - Number(b === COMMAND));
	return Promise.all(
		names.map(async (name) => {
			const path = join(dir, name);
			const content = await readFile(path);
			return { name, content, hash: scriptHash(content), mode: (await stat(path)).mode };
		})
	);
}

/**
 * The record with this release's hashes added. Written before any script is, so
 * a copy this updater installed is never taken for an edit later on, however
 * the renewal ends.
 */
async function recordShipped(
	version: string,
	shipped: ShippedScript[]
): Promise<HostScriptsRecord> {
	const path = join(OWLAT_DIR, HOST_SCRIPTS_RECORD_FILE);
	const text = await readFile(path, 'utf-8').catch(() => '');
	const scripts = { ...parseHostScriptsRecord(text)?.scripts };
	for (const { name, hash } of shipped) {
		scripts[name] = [...(scripts[name] ?? []).filter((known) => known !== hash), hash];
	}
	const record = { version, scripts };
	const next = `${JSON.stringify(record, null, '\t')}\n`;
	if (next !== text) {
		const { uid, gid } = await stat(OWLAT_DIR);
		await replaceFile(path, next, { mode: 0o644, uid, gid });
	}
	return record;
}

async function renew(version: string, shippedDir: string): Promise<HostScriptsRenewal> {
	const result: HostScriptsRenewal = { renewed: [], warnings: [] };
	const scriptsDir = join(OWLAT_DIR, 'scripts');
	const directory = await statOrNull(scriptsDir);
	// An install from the compose file alone has no command to renew.
	if (!directory) return result;
	if (!directory.isDirectory()) {
		result.warnings.push('scripts/ is not a plain directory, so nothing in it was renewed.');
		return result;
	}
	const command = await statOrNull(join(scriptsDir, COMMAND));
	if (!command) return result;

	const shipped = await readShipped(shippedDir);
	const record = await recordShipped(version, shipped);
	for (const { name, content, hash, mode } of shipped) {
		const path = join(scriptsDir, name);
		try {
			const current = await statOrNull(path);
			if (current && !current.isFile()) {
				result.warnings.push(`scripts/${name} is not a regular file, so it was left alone.`);
				continue;
			}
			if (current) {
				const found = await hashOf(path);
				if (found === hash) continue;
				const released = [
					...(record.scripts[name] ?? []),
					...(UNRECORDED_RELEASE_SCRIPTS[name] ?? []),
				];
				if (!released.includes(found)) {
					result.warnings.push(
						`scripts/${name} was changed on this server, so it was kept. To take the one of ` +
							`${version} instead, run in the install directory: ` +
							`docker compose cp updater:/app/owlat-scripts/${name} scripts/${name}`
					);
					continue;
				}
			}
			await replaceFile(path, content, current ?? { mode, uid: command.uid, gid: command.gid });
			result.renewed.push(name);
		} catch (err) {
			result.warnings.push(`scripts/${name} could not be renewed: ${errorMessage(err)}`);
		}
	}
	return result;
}

/**
 * Bring the host's scripts to this updater's release, when that is the release
 * `.env` pins and no rollback is left unfinished. The image names its own
 * release in a file: the container's `OWLAT_VERSION` is what `.env` said when
 * it was created, whatever image runs. A `dev` build renews nothing, because
 * its install directory is somebody's working tree. Never throws.
 */
export async function renewHostScripts(shippedDir = SHIPPED_DIR): Promise<HostScriptsRenewal> {
	try {
		const version = (await readFile(`${shippedDir}.version`, 'utf-8').catch(() => '')).trim();
		if (!isReleaseVersion(version) || (await pinnedVersion()) !== version || unfinishedRollback()) {
			return { renewed: [], warnings: [] };
		}
		return await renew(version, shippedDir);
	} catch (err) {
		return {
			renewed: [],
			warnings: [`The owlat command could not be renewed: ${errorMessage(err)}`],
		};
	}
}
