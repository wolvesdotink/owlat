interface CursorPage<T> {
	page: readonly T[];
	isDone: boolean;
	continueCursor: string;
}

/**
 * Read a paged query to its last page. A page can be empty before the end, so
 * only `isDone` ends the walk. A cursor that repeats fails it: the rows read so
 * far would otherwise look like all of them.
 */
export async function collectPages<T>(
	readPage: (cursor: string | null) => Promise<CursorPage<T>>
): Promise<T[]> {
	const rows: T[] = [];
	const seenCursors = new Set<string>();
	let cursor: string | null = null;
	for (;;) {
		const result = await readPage(cursor);
		for (const row of result.page) rows.push(row);
		if (result.isDone) return rows;
		if (!result.continueCursor || seenCursors.has(result.continueCursor)) {
			throw new Error('Pagination did not advance');
		}
		seenCursors.add(result.continueCursor);
		cursor = result.continueCursor;
	}
}
