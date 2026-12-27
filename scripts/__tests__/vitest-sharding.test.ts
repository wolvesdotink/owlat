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

	it('balances each project group independently across shards', () => {
		const mixed = [
			{ path: 'int1', size: 100, group: 'integration' },
			{ path: 'int2', size: 100, group: 'integration' },
			{ path: 'int3', size: 100, group: 'integration' },
			{ path: 'unit1', size: 500, group: 'unit' },
			{ path: 'unit2', size: 500, group: 'unit' },
			{ path: 'unit3', size: 500, group: 'unit' },
		];
		const shards = balancedShards(mixed, 3);
		for (const shard of shards) {
			expect(shard.filter((f) => f.group === 'integration')).toHaveLength(1);
			expect(shard.filter((f) => f.group === 'unit')).toHaveLength(1);
		}
	});
});
