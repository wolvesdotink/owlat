import { describe, expect, it } from 'vitest';
import { balancedShards } from '../../vitest.sharding';

const files = [900, 500, 400, 400, 100, 100, 100, 0].map((size, i) => ({ path: `f${i}`, size }));

describe('balancedShards', () => {
	it('puts every file in exactly one shard', () => {
		const dealt = balancedShards(files, 3).flat();
		expect(dealt.map((file) => file.path).sort()).toEqual(files.map((file) => file.path));
	});

	it('evens out the sizes', () => {
		const sizes = balancedShards(files, 3).map((shard) =>
			shard.reduce((sum, file) => sum + file.size, 0)
		);
		expect(sizes).toEqual([900, 800, 800]);
	});

	it('gives the same shards whatever order the files are found in', () => {
		expect(balancedShards([...files].reverse(), 3)).toEqual(balancedShards(files, 3));
	});
});
