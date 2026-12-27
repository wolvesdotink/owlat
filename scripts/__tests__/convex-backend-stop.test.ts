/**
 * A Convex backend that stops cleanly removes its scratch folders, and one that
 * was killed gets them cleared before its next start. The first half is a line
 * in every compose file that runs the image, the second is
 * docker/convex-backend-entrypoint.sh, run here against a temporary /convex.
 */
import { execFileSync } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('compose files that run the Convex backend', () => {
	it.each([
		'docker-compose.yml',
		'infra/templates/docker-compose.vps.yml',
		'docker/dev-stack.compose.yml',
		'scripts/kill-tests/compose.yml',
	])('%s stops it with SIGINT, the only signal it handles', (file) => {
		const { services } = parse(readFileSync(join(REPOSITORY_ROOT, file), 'utf-8'), {
			merge: true,
		}) as { services: Record<string, { image?: string; stop_signal?: string }> };
		const backends = Object.values(services).filter((s) => s.image?.includes('/convex-backend:'));
		expect(backends.map((s) => s.stop_signal)).toEqual(['SIGINT']);
	});
});

describe('docker/convex-backend-entrypoint.sh', () => {
	let convex: string;
	let data: string;

	beforeEach(() => {
		convex = mkdtempSync(join(tmpdir(), 'owlat-convex-entrypoint-'));
		data = join(convex, 'data');
		mkdirSync(join(data, 'storage', 'tmp'), { recursive: true });
		mkdirSync(join(data, 'credentials'));
		writeFileSync(join(data, 'storage', 'tmp', 'file'), 'stored');
		writeFileSync(join(data, 'credentials', 'instance_name'), 'name');
		writeFileSync(join(data, 'db.sqlite3'), 'rows');
		writeFileSync(join(convex, 'run_backend.sh'), '#!/bin/sh\nprintf "started:%s\\n" "$@"\n', {
			mode: 0o755,
		});
	});

	afterEach(() => rmSync(convex, { recursive: true, force: true }));

	/** Runs the entrypoint the way the image does, from /convex, and returns its output. */
	function start(env: Record<string, string> = {}): string {
		const script = readFileSync(
			join(REPOSITORY_ROOT, 'docker', 'convex-backend-entrypoint.sh'),
			'utf-8'
		);
		expect(script).toContain('/convex/data/tmp');
		return execFileSync(
			'sh',
			['-c', script.replaceAll('/convex/data', data), 'entrypoint', '--flag', 'a b'],
			{ cwd: convex, encoding: 'utf-8', env: { ...process.env, ...env } }
		);
	}

	function expectDataIntact(): void {
		expect(readFileSync(join(data, 'storage', 'tmp', 'file'), 'utf-8')).toBe('stored');
		expect(readFileSync(join(data, 'credentials', 'instance_name'), 'utf-8')).toBe('name');
		expect(readFileSync(join(data, 'db.sqlite3'), 'utf-8')).toBe('rows');
	}

	it('empties the scratch folder, hidden folders included, then starts upstream with its arguments', () => {
		mkdirSync(join(data, 'tmp', '.tmpAbC123', 'index'), { recursive: true });
		writeFileSync(join(data, 'tmp', '.tmpAbC123', 'index', 'segment'), 'x');

		expect(start()).toBe('started:--flag\nstarted:a b\n');
		expect(readdirSync(join(data, 'tmp'))).toEqual([]);
		expectDataIntact();
	});

	it('starts without a scratch folder', () => {
		expect(start()).toBe('started:--flag\nstarted:a b\n');
		expectDataIntact();
	});

	it('removes a link in the scratch folder, not what it points to', () => {
		mkdirSync(join(data, 'tmp'));
		symlinkSync(join(data, 'storage'), join(data, 'tmp', 'link'));

		start();
		expect(readdirSync(join(data, 'tmp'))).toEqual([]);
		expectDataIntact();
	});

	it('leaves a scratch folder that is itself a link alone', () => {
		symlinkSync(join(data, 'storage'), join(data, 'tmp'));

		expect(start()).toContain('started:');
		expectDataIntact();
	});

	it('starts the backend when the folder cannot be cleared', () => {
		mkdirSync(join(data, 'tmp', 'old'), { recursive: true });
		const bin = join(convex, 'bin');
		mkdirSync(bin);
		writeFileSync(join(bin, 'find'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

		expect(start({ PATH: `${bin}:${process.env['PATH'] ?? ''}` })).toContain('started:');
		expect(existsSync(join(data, 'tmp', 'old'))).toBe(true);
	});
});
