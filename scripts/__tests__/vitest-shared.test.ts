/**
 * vitest.shared.ts is the one copy of the per-workspace vitest boilerplate.
 *
 * Before it, 26 configs repeated the same coverage block and nine carried an
 * `@` source alias (with a matching tsconfig `paths` entry in eight packages)
 * that no file imported. The helper checks pin its output; the tree checks read
 * the real configs so a copied-back block or a revived alias fails the PR that
 * adds it.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi, afterEach } from 'vitest';
afterEach(() => vi.unstubAllEnvs());
import {
	coverageReports,
	localWorkers,
	nodePackageConfig,
	packageCoverage,
} from '../../vitest.shared';
import { systemFreeMemory, usableMemoryMb } from '../usable-memory';
import { PARALLEL_GATE_TIMEOUT_MS } from '../../vitest.timeouts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function trackedFiles(pattern: RegExp): string[] {
	return execFileSync('git', ['ls-files'], { cwd: REPOSITORY_ROOT, encoding: 'utf8' })
		.split('\n')
		.filter((file) => pattern.test(file));
}

function read(relativePath: string): string {
	return readFileSync(join(REPOSITORY_ROOT, relativePath), 'utf8');
}

describe('packageCoverage', () => {
	it('measures src and never counts test files', () => {
		expect(packageCoverage({ lines: 80 })).toEqual({
			provider: 'v8',
			reporter: ['text', 'json-summary', 'html'],
			reportsDirectory: './coverage',
			include: ['src/**/*.ts'],
			exclude: ['**/__tests__/**'],
			thresholds: { lines: 80 },
		});
	});

	it('appends package exclusions after the test trees', () => {
		expect(packageCoverage({ lines: 1, exclude: ['src/index.ts'] }).exclude).toEqual([
			'**/__tests__/**',
			'src/index.ts',
		]);
	});

	it('merges further floors next to the line floor', () => {
		expect(
			packageCoverage({
				lines: 90,
				thresholds: { branches: 85, 'src/parse/**': { lines: 90 } },
			}).thresholds
		).toEqual({ lines: 90, branches: 85, 'src/parse/**': { lines: 90 } });
	});

	it('drops the entire threshold tree only during shard collection', () => {
		const config = { lines: 90, thresholds: { branches: 85, 'src/parse/**': { lines: 95 } } };
		vi.stubEnv('OWLAT_COVERAGE_COLLECT_ONLY', '1');
		expect(packageCoverage(config)).not.toHaveProperty('thresholds');
		vi.stubEnv('OWLAT_COVERAGE_COLLECT_ONLY', '');
		expect(packageCoverage(config).thresholds).toEqual({
			lines: 90,
			branches: 85,
			'src/parse/**': { lines: 95 },
		});
	});

	it('sets no thresholds for a workspace without a floor', () => {
		expect(packageCoverage({ exclude: ['src/index.ts'] })).not.toHaveProperty('thresholds');
	});

	it('shares its reporting half with coverageReports', () => {
		expect(packageCoverage()).toMatchObject(coverageReports());
	});
});

describe('nodePackageConfig', () => {
	it('keeps vitest default timeouts unless the parallel-gate budget is asked for', () => {
		const plain = nodePackageConfig({ coverage: { lines: 50 } });
		expect(plain.test).toMatchObject({
			include: ['src/**/__tests__/**/*.test.ts'],
			environment: 'node',
		});
		expect(plain.test).not.toHaveProperty('testTimeout');
		expect(plain.test).not.toHaveProperty('hookTimeout');

		const gated = nodePackageConfig({ coverage: { lines: 50 }, timeout: 'parallel-gate' });
		expect(gated.test?.testTimeout).toBe(PARALLEL_GATE_TIMEOUT_MS);
		expect(gated.test?.hookTimeout).toBe(PARALLEL_GATE_TIMEOUT_MS);
	});
});

describe('localWorkers', () => {
	const workers = (cores: number, freeMb: number) =>
		localWorkers({ ci: false, cores, freeMb }).maxWorkers;

	it('uses at most half the cores', () => {
		expect(workers(16, 64_000)).toBe(8);
		expect(workers(4, 64_000)).toBe(2);
	});

	it('starts only the workers that fit in the free memory', () => {
		expect(workers(16, 6_000)).toBe(4);
		expect(workers(16, 3_000)).toBe(1);
	});

	it('always leaves one worker', () => {
		expect(workers(16, 0)).toBe(1);
		expect(workers(1, 64_000)).toBe(1);
	});

	it('keeps the vitest default on a CI runner', () => {
		expect(localWorkers({ ci: true, cores: 4, freeMb: 16_000 })).toEqual({});
	});
});

describe('usableMemoryMb', () => {
	const GB = 1024 ** 3;
	const cgroup =
		(files: Record<string, string>) =>
		(path: string): string | undefined =>
			files[path];

	it('is the free system memory when no control group limits this process', () => {
		expect(usableMemoryMb(4 * GB, cgroup({}))).toBe(4096);
		expect(
			usableMemoryMb(
				4 * GB,
				cgroup({
					'/proc/self/cgroup': '0::/app\n',
					'/sys/fs/cgroup/app/memory.max': 'max\n',
					'/sys/fs/cgroup/app/memory.current': `${GB}\n`,
				})
			)
		).toBe(4096);
	});

	it('does not trust the free figure of macOS', () => {
		expect(systemFreeMemory('darwin')).toBe(totalmem() / 2);
	});

	it('honours a limit on a parent group, and counts page cache but not tmpfs as free', () => {
		const read = cgroup({
			'/proc/self/cgroup': '0::/user/session\n',
			'/sys/fs/cgroup/user/memory.max': `${8 * GB}\n`,
			'/sys/fs/cgroup/user/memory.current': `${7 * GB}\n`,
			'/sys/fs/cgroup/user/memory.stat': `anon ${4 * GB}\nfile ${3 * GB}\nshmem ${GB}\nslab_reclaimable 0\n`,
		});
		expect(usableMemoryMb(20 * GB, read)).toBe(3 * 1024);
		expect(usableMemoryMb(2 * GB, read)).toBe(2 * 1024);
	});
});

describe('workspace vitest configs', () => {
	const configs = trackedFiles(/(^|\/)vitest\.config\.ts$/);

	it('finds the configs', () => {
		expect(configs.length).toBeGreaterThan(20);
	});

	it('build coverage through vitest.shared.ts instead of a local copy', () => {
		const copies = configs.filter((file) => /provider:\s*['"]v8['"]/.test(read(file)));
		expect(copies).toEqual([]);
	});

	it('limit their local workers', () => {
		const unlimited = configs.filter(
			(file) => !/\.\.\.localWorkers\(\)|nodePackageConfig\(/.test(read(file))
		);
		expect(unlimited).toEqual([]);
	});

	it('carry no bare `@` source alias', () => {
		const aliased = configs.filter((file) => /['"]@['"]\s*:/.test(read(file)));
		expect(aliased).toEqual([]);
	});

	it('leave no `@/*` path in a package tsconfig', () => {
		const withPaths = trackedFiles(/^(packages|apps)\/[^/]+\/tsconfig\.json$/).filter((file) =>
			read(file).includes('"@/*"')
		);
		expect(withPaths).toEqual([]);
	});
});
