import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { RELEASED_OWLAT, ROOT } = vi.hoisted(() => ({
	RELEASED_OWLAT: '#!/bin/bash\necho 0.6.10\n',
	ROOT: { dir: '' },
}));
vi.mock('../releasedScripts.js', async () => {
	const { createHash } = await import('node:crypto');
	const hash = createHash('sha256').update(RELEASED_OWLAT).digest('hex');
	return { UNRECORDED_RELEASE_SCRIPTS: { owlat: [hash] } };
});

ROOT.dir = mkdtempSync(join(tmpdir(), 'owlat-host-scripts-'));
const OWLAT_DIR = join(ROOT.dir, 'install');
process.env['OWLAT_DIR'] = OWLAT_DIR;
const { renewHostScripts } = await import('../hostScripts.js');

const SCRIPTS = join(OWLAT_DIR, 'scripts');
const RECORD = join(OWLAT_DIR, '.owlat-scripts.json');
const host = (name: string) => readFileSync(join(SCRIPTS, name), 'utf-8');

/** An updater image of `version` carrying `scripts`; returns its scripts directory. */
function image(version: string, scripts: Record<string, string>): string {
	const dir = join(ROOT.dir, `image-${version}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir);
	for (const [name, content] of Object.entries(scripts)) {
		writeFileSync(join(dir, name), content, { mode: 0o755 });
	}
	writeFileSync(`${dir}.version`, `${version}\n`);
	return dir;
}

const pin = (version: string) =>
	writeFileSync(join(OWLAT_DIR, '.env'), `OWLAT_VERSION=${version}\n`);

const V31 = { owlat: 'owlat 0.6.31', 'backup.sh': 'backup 0.6.31' };
const V32 = { owlat: 'owlat 0.6.32', 'backup.sh': 'backup 0.6.32' };

beforeEach(() => {
	rmSync(OWLAT_DIR, { recursive: true, force: true });
	mkdirSync(SCRIPTS, { recursive: true });
	pin('0.6.31');
	writeFileSync(join(SCRIPTS, 'owlat'), RELEASED_OWLAT, { mode: 0o755 });
});
afterAll(() => rmSync(ROOT.dir, { recursive: true, force: true }));

describe('renewHostScripts', () => {
	it('replaces an older release’s command and adds a script that release did not have', async () => {
		const result = await renewHostScripts(image('0.6.31', V31));

		expect(result).toEqual({ renewed: ['backup.sh', 'owlat'], warnings: [] });
		expect(host('owlat')).toBe(V31.owlat);
		expect(host('backup.sh')).toBe(V31['backup.sh']);
		expect(lstatSync(join(SCRIPTS, 'backup.sh')).mode & 0o777).toBe(0o755);
		expect(readdirSync(SCRIPTS).sort()).toEqual(['backup.sh', 'owlat']);
	});

	it('does nothing the second time', async () => {
		const shipped = image('0.6.31', V31);
		await renewHostScripts(shipped);
		const record = readFileSync(RECORD, 'utf-8');

		expect(await renewHostScripts(shipped)).toEqual({ renewed: [], warnings: [] });
		expect(readFileSync(RECORD, 'utf-8')).toBe(record);
	});

	it('keeps a changed script and says so, and still renews the others', async () => {
		writeFileSync(join(SCRIPTS, 'backup.sh'), 'my own backup');

		const result = await renewHostScripts(image('0.6.31', V31));

		expect(result.renewed).toEqual(['owlat']);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain('scripts/backup.sh was changed on this server');
		expect(host('backup.sh')).toBe('my own backup');
	});

	it('knows its own copies on the next update, and an edit made in between', async () => {
		await renewHostScripts(image('0.6.31', V31));
		writeFileSync(join(SCRIPTS, 'backup.sh'), 'edited after the update');
		pin('0.6.32');

		const result = await renewHostScripts(image('0.6.32', V32));

		expect(result.renewed).toEqual(['owlat']);
		expect(host('owlat')).toBe(V32.owlat);
		expect(host('backup.sh')).toBe('edited after the update');
	});

	it('leaves the scripts alone after a rollback, and follows an updater recreated at the older release', async () => {
		const older = image('0.6.31', V31);
		const newer = image('0.6.32', V32);
		await renewHostScripts(older);
		pin('0.6.32');
		await renewHostScripts(newer);
		pin('0.6.31');

		expect(await renewHostScripts(newer)).toEqual({ renewed: [], warnings: [] });
		expect(host('owlat')).toBe(V32.owlat);

		expect((await renewHostScripts(older)).renewed).toEqual(['backup.sh', 'owlat']);
		expect(host('owlat')).toBe(V31.owlat);
	});

	it('waits while a rollback is unfinished', async () => {
		mkdirSync(join(OWLAT_DIR, '.owlat-update-snapshot'));
		writeFileSync(
			join(OWLAT_DIR, '.owlat-update-snapshot', 'snapshot.json'),
			JSON.stringify({
				id: 'snap-abc123-0123abcd',
				state: 'restoring',
				takenAt: 1,
				fromVersion: '0.6.30',
				targetVersion: '0.6.31',
				mounts: [],
				files: ['docker-compose.yml', '.env'],
				absent: ['docker-compose.override.yml'],
				paused: [],
			})
		);
		expect(await renewHostScripts(image('0.6.31', V31))).toEqual({ renewed: [], warnings: [] });
		expect(host('owlat')).toBe(RELEASED_OWLAT);
	});

	it('never touches the working tree of a dev build', async () => {
		pin('dev');
		expect((await renewHostScripts(image('dev', V31))).renewed).toEqual([]);
		expect(host('owlat')).toBe(RELEASED_OWLAT);
	});

	it('adds nothing to an install without the command', async () => {
		rmSync(join(SCRIPTS, 'owlat'));
		expect(await renewHostScripts(image('0.6.31', V31))).toEqual({ renewed: [], warnings: [] });
		expect(readdirSync(SCRIPTS)).toEqual([]);
		expect(existsSync(RECORD)).toBe(false);
	});

	it('follows no symlink, of a script or of the directory', async () => {
		const outside = join(ROOT.dir, 'outside');
		rmSync(outside, { recursive: true, force: true });
		mkdirSync(outside);
		writeFileSync(join(outside, 'owlat'), RELEASED_OWLAT);
		rmSync(join(SCRIPTS, 'owlat'));
		symlinkSync(join(outside, 'owlat'), join(SCRIPTS, 'owlat'));

		const linkedFile = await renewHostScripts(image('0.6.31', V31));
		expect(linkedFile.warnings[0]).toContain('scripts/owlat is not a regular file');

		rmSync(SCRIPTS, { recursive: true });
		symlinkSync(outside, SCRIPTS);
		const linkedDirectory = await renewHostScripts(image('0.6.31', V31));
		expect(linkedDirectory.warnings[0]).toContain('scripts/ is not a plain directory');
		expect(readFileSync(join(outside, 'owlat'), 'utf-8')).toBe(RELEASED_OWLAT);
		expect(readdirSync(outside)).toEqual(['owlat']);
	});

	it('keeps the mode, and leaves a script that is being read as it was', async () => {
		chmodSync(join(SCRIPTS, 'owlat'), 0o700);
		const running = openSync(join(SCRIPTS, 'owlat'), 'r');
		try {
			await renewHostScripts(image('0.6.31', V31));
			const seen = Buffer.alloc(RELEASED_OWLAT.length);
			readSync(running, seen, 0, seen.length, 0);
			expect(seen.toString()).toBe(RELEASED_OWLAT);
		} finally {
			closeSync(running);
		}
		expect(host('owlat')).toBe(V31.owlat);
		expect(lstatSync(join(SCRIPTS, 'owlat')).mode & 0o777).toBe(0o700);
	});

	it.skipIf(process.getuid?.() === 0)(
		'warns, and leaves no partial file, when the directory cannot be written',
		async () => {
			chmodSync(SCRIPTS, 0o555);
			try {
				const result = await renewHostScripts(image('0.6.31', V31));
				expect(result.renewed).toEqual([]);
				expect(result.warnings).toHaveLength(2);
				expect(result.warnings[1]).toContain('scripts/owlat could not be renewed');
			} finally {
				chmodSync(SCRIPTS, 0o755);
			}
			expect(readdirSync(SCRIPTS)).toEqual(['owlat']);
			// What failed is tried again, and the old copy is still a known one.
			expect((await renewHostScripts(image('0.6.31', V31))).renewed).toHaveLength(2);
		}
	);
});
