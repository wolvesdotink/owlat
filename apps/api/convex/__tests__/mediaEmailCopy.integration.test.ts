import { convexTest } from 'convex-test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type * as SessionOrganizationModule from '../lib/sessionOrganization';
import { loadBrandKit } from '../workspaces/brandKit';
import { mediaAssetsStep } from '../workspaces/deletion/steps/mediaAssets';

/**
 * The PNG or JPEG copy of a library picture that not every mail app shows
 * (`mediaAssets.emailCopy`): who may add it, that a picture gets one only once,
 * and that it goes wherever its picture goes.
 */

const session = vi.hoisted(() => ({ userId: 'admin-1', role: 'admin' as string }));

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual<typeof SessionOrganizationModule>(
		'../lib/sessionOrganization'
	);
	const context = async () => ({ ...session, activeOrganizationId: 'org-1' });
	return {
		...actual,
		requireOrgMember: vi.fn(context),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn(async () => session.userId),
		getMutationContext: vi.fn(context),
	};
});

const modules = import.meta.glob('../**/*.*s');
type TestApp = ReturnType<typeof convexTest>;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

beforeEach(() => {
	session.userId = 'admin-1';
	session.role = 'admin';
});

async function seedPicture(
	t: TestApp,
	overrides: { mimeType?: string; tags?: string[] } = {}
): Promise<Id<'mediaAssets'>> {
	return await t.run(async (ctx) => {
		const storageId = await ctx.storage.store(new Blob(['<svg/>'], { type: 'image/svg+xml' }));
		const assetId = await ctx.db.insert('mediaAssets', {
			storageId,
			filename: 'logo.svg',
			mimeType: 'image/svg+xml',
			fileSize: 6,
			url: 'https://files.example.com/logo.svg',
			uploadedBy: 'admin-1',
			createdAt: 1,
			updatedAt: 1,
			...overrides,
		});
		await ctx.db.insert('storageUploads', {
			storageId,
			userId: 'admin-1',
			organizationId: 'org-1',
			status: 'bound',
			resourceKey: `mediaAssets:${assetId}`,
		});
		return assetId;
	});
}

async function upload(t: TestApp, bytes: number[] = PNG, userId = 'admin-1') {
	return await t.run(async (ctx) => {
		const storageId = await ctx.storage.store(new Blob([new Uint8Array(bytes)]));
		await ctx.db.insert('storageUploads', {
			storageId,
			userId,
			organizationId: 'org-1',
			status: 'uploaded',
			expiresAt: Date.now() + 60_000,
		});
		return storageId;
	});
}

const addCopy = async (
	t: TestApp,
	assetId: Id<'mediaAssets'>,
	storageId: Id<'_storage'>
): Promise<{ url: string; storageId: Id<'_storage'> }> =>
	await t.mutation(api.workspaces.mediaAssets.setEmailCopy, {
		assetId,
		storageId,
		mimeType: 'image/png',
		width: 1600,
		height: 400,
	});

const getAsset = (t: TestApp, assetId: Id<'mediaAssets'>) =>
	t.run(async (ctx) => await ctx.db.get(assetId));
const hasBlob = (t: TestApp, storageId: Id<'_storage'>) =>
	t.run(async (ctx) => (await ctx.db.system.get(storageId)) !== null);

describe('workspaces.mediaAssets.setEmailCopy', () => {
	it('keeps the original and stores the copy on its row', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t);
		const storageId = await upload(t);

		const copy = await addCopy(t, assetId, storageId);

		expect(copy.storageId).toBe(storageId);
		expect(await getAsset(t, assetId)).toMatchObject({
			filename: 'logo.svg',
			mimeType: 'image/svg+xml',
			url: 'https://files.example.com/logo.svg',
			emailCopy: {
				storageId,
				url: copy.url,
				mimeType: 'image/png',
				fileSize: PNG.length,
				width: 1600,
				height: 400,
			},
		});
		// Not the scan of a library file, which would hold the copy's size against
		// the picture's and delete the picture.
		const jobs = await t.run(
			async (ctx) => await ctx.db.system.query('_scheduled_functions').collect()
		);
		expect(jobs.map((job) => job.name)).toEqual(['workspaces/mediaAssetScan:scanEmailCopyBytes']);
	});

	it('answers with the copy a picture already has, and leaves the second upload to expire', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t);
		const first = await addCopy(t, assetId, await upload(t));
		const late = await upload(t);

		expect(await addCopy(t, assetId, late)).toEqual(first);
		const receipt = await t.run(
			async (ctx) =>
				await ctx.db
					.query('storageUploads')
					.withIndex('by_storage', (q) => q.eq('storageId', late))
					.unique()
		);
		expect(receipt?.status).toBe('uploaded');
	});

	it('is refused without media:manage, for an upload of someone else and for a chat file', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t);
		const foreign = await upload(t, PNG, 'admin-2');
		await expect(addCopy(t, assetId, foreign)).rejects.toThrow(/unclaimed upload/);

		const chatFile = await seedPicture(t, { tags: ['chat-attachment'] });
		await expect(addCopy(t, chatFile, await upload(t))).rejects.toThrow(/not found/i);

		session.role = 'editor';
		await expect(addCopy(t, assetId, await upload(t))).rejects.toThrow(/owners and admins/);
		expect((await getAsset(t, assetId))?.emailCopy).toBeUndefined();
	});

	it('is refused for a picture every mail app shows', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t, { mimeType: 'image/png' });
		await expect(addCopy(t, assetId, await upload(t))).rejects.toThrow(/needs no copy/);
	});
});

describe('what happens to a picture happens to its email copy', () => {
	async function pictureWithCopy(t: TestApp) {
		const assetId = await seedPicture(t);
		const copy = await addCopy(t, assetId, await upload(t));
		return { assetId, copy, original: (await getAsset(t, assetId))!.storageId };
	}

	it('deletes both files with the picture', async () => {
		const t = convexTest(schema, modules);
		const { assetId, copy, original } = await pictureWithCopy(t);
		await t.mutation(api.workspaces.mediaAssets.bulkDelete, { assetIds: [assetId] });
		expect(await hasBlob(t, original)).toBe(false);
		expect(await hasBlob(t, copy.storageId)).toBe(false);
	});

	it('deletes both files when the scan quarantines the picture', async () => {
		const t = convexTest(schema, modules);
		const { assetId, copy, original } = await pictureWithCopy(t);
		await t.mutation(internal.workspaces.mediaAssetScan.quarantineAsset, {
			assetId,
			storageId: original,
			reason: 'dangerous signature',
		});
		expect(await getAsset(t, assetId)).toBeNull();
		expect(await hasBlob(t, original)).toBe(false);
		expect(await hasBlob(t, copy.storageId)).toBe(false);
	});

	it('deletes both files when the picture is far larger than it said', async () => {
		const t = convexTest(schema, modules);
		const { assetId, copy, original } = await pictureWithCopy(t);
		await t.mutation(internal.workspaces.mediaAssetScan.reconcileAssetSize, {
			assetId,
			storageId: original,
			actualSize: 10_000_000,
		});
		expect(await getAsset(t, assetId)).toBeNull();
		expect(await hasBlob(t, original)).toBe(false);
		expect(await hasBlob(t, copy.storageId)).toBe(false);
	});

	it('deletes both files when the workspace is deleted', async () => {
		const t = convexTest(schema, modules);
		const { copy, original } = await pictureWithCopy(t);
		await t.run(async (ctx) => await mediaAssetsStep.deleteBatch(ctx as never));
		expect(await hasBlob(t, original)).toBe(false);
		expect(await hasBlob(t, copy.storageId)).toBe(false);
	});

	it('counts an email that shows the copy as a use, and the bytes of the copy', async () => {
		const t = convexTest(schema, modules);
		const { assetId, copy } = await pictureWithCopy(t);
		await t.run(async (ctx) => {
			await ctx.db.insert('emailBlocks', {
				name: 'Header',
				content: JSON.stringify([{ type: 'image', content: { src: copy.url } }]),
				usageCount: 0,
				createdAt: 1,
				updatedAt: 1,
			});
		});
		expect(await t.query(api.workspaces.mediaAssets.countUsage, { assetId })).toEqual({ count: 1 });
		expect(await t.query(api.workspaces.mediaAssets.getStats, {})).toMatchObject({
			totalCount: 1,
			totalBytes: 6 + PNG.length,
		});
	});

	it('is the file the public API lists, so an image block written through it shows everywhere', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t);
		const list = async () =>
			(await t.query(internal.publicApi.media.listForApi, { limit: 10, cursor: null })).data;
		expect(await list()).toMatchObject([
			{ url: 'https://files.example.com/logo.svg', contentType: 'image/svg+xml', size: 6 },
		]);

		const copy = await addCopy(t, assetId, await upload(t));
		expect(await list()).toMatchObject([
			{ filename: 'logo.svg', url: copy.url, contentType: 'image/png', size: PNG.length },
		]);
	});

	it('is the logo the brand kit puts into emails', async () => {
		const t = convexTest(schema, modules);
		const { assetId, copy } = await pictureWithCopy(t);
		await t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', {
				brandKit: { logoMediaAssetId: assetId },
				createdAt: 1,
				updatedAt: 1,
			} as never);
			expect((await loadBrandKit(ctx)).logos.light).toEqual({
				url: copy.url,
				storageId: copy.storageId,
				mediaAssetId: assetId,
			});
		});
	});
});

describe('workspaces.brandKit.logosWithoutEmailCopy', () => {
	it('names the kit logos that still need one, and none once they have it', async () => {
		const t = convexTest(schema, modules);
		const light = await seedPicture(t);
		const dark = await seedPicture(t, { mimeType: 'image/png' });
		await t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', {
				brandKit: { logoMediaAssetId: light, logoDarkMediaAssetId: dark },
				createdAt: 1,
				updatedAt: 1,
			} as never);
		});
		const pending = () => t.query(api.workspaces.brandKit.logosWithoutEmailCopy, {});

		expect(await pending()).toEqual([
			{
				mediaAssetId: light,
				storageId: (await getAsset(t, light))!.storageId,
				url: 'https://files.example.com/logo.svg',
				filename: 'logo.svg',
				mimeType: 'image/svg+xml',
			},
		]);
		await addCopy(t, light, await upload(t));
		expect(await pending()).toEqual([]);
	});
});

describe('the byte scan of an email copy', () => {
	it('drops a copy that is no PNG or JPEG and keeps the picture', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t);
		const storageId = await upload(t, [0x4d, 0x5a, 0x90, 0x00]);
		await addCopy(t, assetId, storageId);

		await t.action(internal.workspaces.mediaAssetScan.scanEmailCopyBytes, { assetId, storageId });

		const asset = await getAsset(t, assetId);
		expect(asset).not.toBeNull();
		expect(asset?.emailCopy).toBeUndefined();
		expect(await hasBlob(t, storageId)).toBe(false);
	});

	it('keeps a real one, and the size of the picture', async () => {
		const t = convexTest(schema, modules);
		const assetId = await seedPicture(t);
		const storageId = await upload(t);
		await addCopy(t, assetId, storageId);

		await t.action(internal.workspaces.mediaAssetScan.scanEmailCopyBytes, { assetId, storageId });

		expect(await getAsset(t, assetId)).toMatchObject({ fileSize: 6, emailCopy: { storageId } });
	});
});
