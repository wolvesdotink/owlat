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

/**
 * Deal `files`, largest first, each to the shard with the least so far.
 * When files carry a `group` (such as a Vitest project name), each group is
 * balanced independently across all shards so slower project environments
 * (e.g. edge-runtime integration suites vs node unit suites) cannot clump onto
 * one shard.
 */
export function balancedShards<T extends { path: string; size: number; group?: string }>(
	files: readonly T[],
	count: number
): T[][] {
	const shards = Array.from({ length: count }, () => ({ size: 0, files: [] as T[] }));
	const byGroup = new Map<string, T[]>();
	for (const file of files) {
		const key = file.group ?? '';
		const bucket = byGroup.get(key);
		if (bucket) bucket.push(file);
		else byGroup.set(key, [file]);
	}
	const groups = [...byGroup.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [, bucket] of groups) {
		const groupSizes = Array.from({ length: count }, () => 0);
		const ordered = [...bucket].sort(
			(a, b) => b.size - a.size || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
		);
		for (const file of ordered) {
			let best = 0;
			for (let i = 1; i < count; i++) {
				if (
					groupSizes[i]! < groupSizes[best]! ||
					(groupSizes[i]! === groupSizes[best]! && shards[i]!.size < shards[best]!.size)
				)
					best = i;
			}
			groupSizes[best]! += file.size;
			shards[best]!.size += file.size;
			shards[best]!.files.push(file);
		}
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
			group: spec.project.name,
			size: statSync(spec.moduleId).size,
		}));
		return balancedShards(files, shard.count)[shard.index - 1]!.map((file) => file.spec);
	}
}
