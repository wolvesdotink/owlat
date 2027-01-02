import { describe, expect, it, vi } from 'vitest';
import { collectPages } from '../collectPages';

describe('collectPages', () => {
	it('reads to the last page, past an empty one', async () => {
		const pages = [
			{ page: [1, 2], isDone: false, continueCursor: 'a' },
			{ page: [], isDone: false, continueCursor: 'b' },
			{ page: [3], isDone: true, continueCursor: '' },
		];
		const readPage = vi.fn(async (_cursor: string | null) => pages.shift()!);

		expect(await collectPages(readPage)).toEqual([1, 2, 3]);
		expect(readPage.mock.calls).toEqual([[null], ['a'], ['b']]);
	});

	it('fails on a cursor that does not advance', async () => {
		const readPage = async () => ({ page: [1], isDone: false, continueCursor: 'a' });

		await expect(collectPages(readPage)).rejects.toThrow('Pagination did not advance');
	});
});
