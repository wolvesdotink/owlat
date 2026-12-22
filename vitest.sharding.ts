/**
 * Splits a sharded run by test file size instead of by file count, so no shard
 * collects most of the long suites. Vitest's own split hashes the paths, which
 * leaves the API's slowest shard with almost twice the work of its fastest.
 *
 * Every shard computes the whole assignment by itself and keeps its own part,
 * so it may depend on nothing but the checkout: file sizes and paths, never
 * recorded durations, which differ between runners.
 */
import { statSync } from 'node:fs';
import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

/** Deal `files`, largest first, each to the shard with the least so far. */
export function balancedShards<T extends { path: string; size: number }>(
	files: readonly T[],
	count: number
): T[][] {
	const shards = Array.from({ length: count }, () => ({ size: 0, files: [] as T[] }));
	const ordered = [...files].sort(
		(a, b) => b.size - a.size || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
	);
	for (const file of ordered) {
		const lightest = shards.reduce((min, shard) => (shard.size < min.size ? shard : min));
		lightest.size += file.size;
		lightest.files.push(file);
	}
	return shards.map((shard) => shard.files);
}

export class SizeBalancedSequencer extends BaseSequencer {
	override async shard(specs: TestSpecification[]): Promise<TestSpecification[]> {
		const { root, shard } = this.ctx.config;
		if (!shard) return specs;
		const files = specs.map((spec) => ({
			spec,
			// The project too: one file may run in several.
			path: `${relative(root, spec.moduleId)}|${spec.project.name}`,
			size: statSync(spec.moduleId).size,
		}));
		return balancedShards(files, shard.count)[shard.index - 1]!.map((file) => file.spec);
	}
}
