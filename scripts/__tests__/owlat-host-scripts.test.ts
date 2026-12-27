/**
 * The updater image carries the host's `owlat` command and every script it
 * calls, and brings them to its release on the server
 * (apps/updater/src/hostScripts.ts). One COPY line in the updater's Dockerfile
 * lists them. A script missing from it would stay at the version the server was
 * installed with, while the command that calls it moves on.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(REPOSITORY_ROOT, path), 'utf8');

const copyLine = /^COPY (.+) \.\/owlat-scripts\/$/m.exec(read('apps/updater/Dockerfile'));
const shipped = (copyLine?.[1] ?? '').split(' ').map((path) => path.replace(/^scripts\//, ''));

describe('the scripts the updater image carries', () => {
	it('starts with the owlat command', () => {
		expect(shipped).toContain('owlat');
	});

	it.each(shipped)('holds every script that %s names', (script) => {
		const inScripts = new Set(readdirSync(join(REPOSITORY_ROOT, 'scripts')));
		const named = read(`scripts/${script}`)
			.split('\n')
			.filter((line) => !/^\s*(#|\/\/|\*)/.test(line))
			.flatMap((line) => line.match(/[\w-]+\.(?:sh|mjs|cjs|js|ts|py)\b/g) ?? [])
			.filter((name) => inScripts.has(name));
		expect(shipped).toEqual(expect.arrayContaining(named));
	});

	it('finds the scripts owlat is known to call, so the scan above sees them', () => {
		const owlat = read('scripts/owlat');
		for (const name of ['backup.sh', 'restore.sh', 'setup.sh', 'read-feature-flags.mjs']) {
			expect(owlat).toContain(name);
			expect(shipped).toContain(name);
		}
	});
});
