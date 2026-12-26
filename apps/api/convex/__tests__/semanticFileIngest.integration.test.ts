import { convexTest } from 'convex-test';
import { describe, it, expect } from 'vitest';
import schema from '../schema';
import { internal } from '../_generated/api';

const modules = import.meta.glob('../**/*.*s');

/**
 * `files/library.ingest` is the server-side entry point for the automatic
 * (non-upload) source types — inbound email attachments and agent artifacts.
 * Before it existed, `insertSemanticFile` had no exported caller other than the
 * user-upload `create` mutation, so the `email_attachment` / `agent_generated`
 * source filters on /dashboard/files could never match a row.
 */
describe('files/library.ingest', () => {
	it('inserts an email_attachment row that the source filter can match', async () => {
		const t = convexTest(schema, modules);
		const storageId = await t.run((ctx) => ctx.storage.store(new Blob(['contract text'])));

		const fileId = await t.mutation(internal.files.library.ingest, {
			storageId,
			filename: 'contract.pdf',
			mimeType: 'application/pdf',
			fileSize: 13,
			sourceType: 'email_attachment',
			sourceMessageId: 'msg-1@example.com',
		});

		expect(fileId).not.toBeNull();
		const row = await t.run((ctx) => ctx.db.get(fileId!));
		expect(row?.sourceType).toBe('email_attachment');
		expect(row?.sourceMessageId).toBe('msg-1@example.com');
		expect(row?.version).toBe(1);
	});
});
