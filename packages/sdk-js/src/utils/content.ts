import type { ContentWriteOptions } from '../types/templates';

/** The path of a page of a cursor list. */
export function pagePath(
	path: string,
	params?: { limit?: number; cursor?: string | null }
): string {
	const searchParams = new URLSearchParams();
	if (params?.limit) searchParams.set('limit', String(params.limit));
	if (params?.cursor) searchParams.set('cursor', params.cursor);
	const queryString = searchParams.toString();
	return queryString ? `${path}?${queryString}` : path;
}

/** The path of a write, which a published email refuses unless it says so. */
export const writePath = (path: string, options?: ContentWriteOptions) =>
	options?.whilePublished ? `${path}?whilePublished=true` : path;

/** The `If-Match` value for a revision. */
export function revisionHeader(revision: number | undefined): string | undefined {
	return revision === undefined ? undefined : `"${revision}"`;
}
