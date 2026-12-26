/**
 * The media library and system mail endpoints (`workspaces/mediaAssets`,
 * `workspaces/mediaAssetScan`, `auth/accountDeletionEmail`,
 * `contacts/confirmationEmail{,Queries}`): what each reads, writes, schedules
 * and sends, and the auth floor each keeps. The clock is faked; scheduled work
 * is read by the function it targets and never run. The system mail transport
 * is replaced by a stub that records what it was asked to send.
 */

import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { convexTest, type TestConvex } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import { internalAction } from '../_generated/server';
import * as runtimeLog from '../lib/runtimeLog';
import { linkMailArgs, systemMailArgs } from '../maintenance/systemMail';
import { resolveContact } from '../contacts/resolution';
import {
	createTestBlockedEmail,
	createTestContact,
	createTestDomain,
	createTestInstanceSettings,
} from './factories';
import { recordUploadedBlob } from './uploadFixtures.testlib';

const session = vi.hoisted(() => ({
	role: 'owner' as 'owner' | 'admin' | 'editor',
	isMember: true,
}));

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual<Record<string, unknown>>('../lib/sessionOrganization');
	const member = () => {
		if (!session.isMember) throw new Error('forbidden: not an org member');
		return { userId: 'test-user', role: session.role, activeOrganizationId: 'org-1' };
	};
	return {
		...actual,
		requireOrgMember: vi.fn(async () => member()),
		getMutationContext: vi.fn(async () => member()),
		isActiveOrgMember: vi.fn(async () => session.isMember),
	};
});

/** What the stubbed system mail transport was asked to send, in order. */
const sent = vi.hoisted(() => [] as unknown[]);

const modules = {
	...import.meta.glob('../**/*.*s'),
	'../maintenance/systemMail.ts': async () => ({
		sendSystemEmail: internalAction({
			args: systemMailArgs,
			handler: async (_ctx, args) => {
				sent.push(args);
				return null;
			},
		}),
		sendLinkEmail: internalAction({
			args: linkMailArgs,
			handler: async (_ctx, args) => {
				sent.push(args);
				return null;
			},
		}),
	}),
};
const NOW = Date.UTC(2026, 9, 1, 12);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
/** A Windows executable's `MZ` signature behind an image name. */
const PE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 3, 0, 0, 0, 4, 0, 0, 0]);

type T = TestConvex<typeof schema>;

beforeEach(() => {
	session.role = 'owner';
	session.isMember = true;
	sent.length = 0;
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	vi.spyOn(runtimeLog, 'logError').mockImplementation(() => {});
	vi.stubEnv('DEFAULT_FROM_DOMAIN', 'owlat.example');
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

/** A blob the caller uploaded and has not registered yet. */
async function uploaded(t: T, bytes: Uint8Array = PNG): Promise<Id<'_storage'>> {
	return await t.run(async (ctx) => {
		const storageId = await ctx.storage.store(
			new Blob([bytes.buffer as ArrayBuffer], { type: 'image/png' })
		);
		await recordUploadedBlob(ctx, storageId, 'test-user', 'org-1');
		return storageId;
	});
}

/** A library asset whose recorded size is `claimed`, as the client reported it. */
async function asset(t: T, bytes: Uint8Array, claimed: number) {
	const storageId = await uploaded(t, bytes);
	const assetId = await t.mutation(api.workspaces.mediaAssets.create, {
		storageId,
		filename: 'logo.png',
		mimeType: 'image/png',
		fileSize: claimed,
	});
	// `create` stores the server-measured size; put the client's claim back.
	await t.run(async (ctx) => await ctx.db.patch(assetId, { fileSize: claimed }));
	return { assetId, storageId };
}

/**
 * The rows a write leaves behind, without their ids, blob ids and URLs, plus
 * the function each scheduled job targets.
 */
async function written(t: T) {
	return await t.run(async (ctx) => ({
		mediaAssets: (await ctx.db.query('mediaAssets').collect()).map(
			({ _id, _creationTime, storageId, url, ...rest }) => rest
		),
		storageUploads: (await ctx.db.query('storageUploads').collect()).map(
			({ _id, _creationTime, storageId, resourceKey, ...rest }) => rest
		),
		scheduled: (await ctx.db.system.query('_scheduled_functions').collect()).map((job) => job.name),
	}));
}

describe('media library endpoints', () => {
	it('create, update and bulkDelete write the asset and its upload record, and schedule the byte scan', async () => {
		const t = convexTest(schema, modules);
		const assetId = await t.mutation(api.workspaces.mediaAssets.create, {
			storageId: await uploaded(t),
			filename: 'logo.png',
			mimeType: 'image/png',
			fileSize: 1,
			tags: ['brand'],
		});
		const created = await written(t);
		// The stored size is the measured one, not the client's claim.
		expect(created.mediaAssets).toMatchObject([{ filename: 'logo.png', fileSize: PNG.length }]);
		expect(created.storageUploads).toMatchObject([{ status: 'bound' }]);
		expect(created.scheduled).toEqual(['workspaces/mediaAssetScan:scanAssetBytes']);

		const edit = { alt: 'The logo', tags: ['brand', 'dark'] };
		await t.mutation(api.workspaces.mediaAssets.update, { assetId, ...edit });
		expect((await written(t)).mediaAssets).toMatchObject([edit]);

		await t.mutation(api.workspaces.mediaAssets.bulkDelete, { assetIds: [assetId] });
		const after = await written(t);
		expect(after.mediaAssets).toEqual([]);
		expect(after.storageUploads).toEqual([]);
	});

	it("the reads answer the library, its totals, an asset's usage and the tags", async () => {
		const t = convexTest(schema, modules);
		const { assetId, storageId } = await asset(t, PNG, PNG.length);
		await t.mutation(api.workspaces.mediaAssets.update, { assetId, tags: ['brand'] });
		await t.run(async (ctx) => {
			await ctx.db.insert('emailBlocks', {
				name: 'Header',
				content: JSON.stringify({ storageId }),
				usageCount: 0,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		const page = { paginationOpts: { numItems: 10, cursor: null } };

		const list = await t.query(api.workspaces.mediaAssets.list, page);
		expect(list.page.map((row) => row.filename)).toEqual(['logo.png']);

		expect(await t.query(api.workspaces.mediaAssets.getStats, {})).toEqual({
			totalCount: 1,
			totalBytes: PNG.length,
			truncated: false,
		});
		expect(await t.query(api.workspaces.mediaAssets.countUsage, { assetId })).toEqual({ count: 1 });
		expect(await t.query(api.workspaces.mediaAssets.listTags, {})).toEqual(['brand']);
	});

	it('keep the media:manage write floor and the member read floor', async () => {
		const t = convexTest(schema, modules);
		const { assetId } = await asset(t, PNG, PNG.length);
		const storageId = await uploaded(t);

		session.role = 'editor';
		await expect(
			t.mutation(api.workspaces.mediaAssets.create, {
				storageId,
				filename: 'other.png',
				mimeType: 'image/png',
				fileSize: 1,
			})
		).rejects.toThrow('Only owners and admins can create media assets');
		await expect(
			t.mutation(api.workspaces.mediaAssets.update, { assetId, alt: 'Nope' })
		).rejects.toThrow('Only owners and admins can update media assets');
		await expect(
			t.mutation(api.workspaces.mediaAssets.bulkDelete, { assetIds: [assetId] })
		).rejects.toThrow('Only owners and admins can bulk-delete media assets');
		// An editor still reads the library, as every member does.
		expect(await t.query(api.workspaces.mediaAssets.getStats, {})).toMatchObject({ totalCount: 1 });

		session.isMember = false;
		const notMember = /not an org member/;
		const page = { paginationOpts: { numItems: 10, cursor: null } };
		await expect(t.query(api.workspaces.mediaAssets.list, page)).rejects.toThrow(notMember);
		await expect(t.query(api.workspaces.mediaAssets.getStats, {})).rejects.toThrow(notMember);
		await expect(t.query(api.workspaces.mediaAssets.countUsage, { assetId })).rejects.toThrow(
			notMember
		);
		await expect(t.query(api.workspaces.mediaAssets.listTags, {})).rejects.toThrow(notMember);
		// Nothing the refused writes asked for landed.
		expect((await written(t)).mediaAssets.map((row) => [row.filename, row.alt])).toEqual([
			['logo.png', undefined],
		]);
	});
});

describe('upload scan', () => {
	it('scanAssetBytes quarantines a disguised or under-reported upload and corrects a small drift', async () => {
		for (const [bytes, claimed, kept] of [
			// A disguised executable is quarantined.
			[PE, PE.length, []],
			// A small drift is corrected to the measured size.
			[PNG, PNG.length - 1, [PNG.length]],
			// A gross under-report is quarantined.
			[PNG, 2, []],
		] as const) {
			const t = convexTest(schema, modules);
			await t.action(
				internal.workspaces.mediaAssetScan.scanAssetBytes,
				await asset(t, bytes, claimed)
			);
			expect((await written(t)).mediaAssets.map((row) => row.fileSize)).toEqual(kept);
		}
	});

	it('reconcileAssetSize stores the measured size; quarantineAsset deletes the asset and its upload', async () => {
		const t = convexTest(schema, modules);
		const stored = await asset(t, PNG, PNG.length - 1);

		await t.mutation(internal.workspaces.mediaAssetScan.reconcileAssetSize, {
			...stored,
			actualSize: PNG.length,
		});
		expect((await written(t)).mediaAssets).toMatchObject([{ fileSize: PNG.length }]);

		await t.mutation(internal.workspaces.mediaAssetScan.quarantineAsset, {
			...stored,
			reason: 'dangerous file signature',
		});
		const after = await written(t);
		expect(after.mediaAssets).toEqual([]);
		expect(after.storageUploads).toEqual([]);
	});
});

describe('system mail actions', () => {
	it('sendAccountDeletionEmail sends the localized mail with the cancellation link', async () => {
		const t = convexTest(schema, modules);
		const args = {
			email: 'leaving@example.com',
			scheduledForDeletion: NOW,
			cancellationToken: 'cancel token',
			siteUrl: 'https://owlat.example',
			locale: 'de' as const,
		};

		expect(
			await t.action(internal.auth.accountDeletionEmail.sendAccountDeletionEmail, args)
		).toEqual({ success: true });
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ to: 'leaving@example.com' });
		expect(JSON.stringify(sent[0])).toContain('cancel-deletion?token=cancel%20token');
	});

	it('sendConfirmationEmail sends the DOI mail from the default sender', async () => {
		const t = convexTest(schema, modules);
		await t.run(async (ctx) => {
			// The default sender's domain: non-campaign mail is refused from any other.
			await ctx.db.insert(
				'domains',
				createTestDomain({
					domain: 'owlat.example',
					status: 'verified',
					lastVerifiedAt: Date.now(),
				})
			);
			await ctx.db.insert(
				'instanceSettings',
				createTestInstanceSettings({
					defaultFromName: 'Owlat News',
					defaultFromEmail: 'news@owlat.example',
				})
			);
		});
		const args = {
			email: 'reader@example.com',
			firstName: 'Ada',
			confirmationToken: 'doi-token',
			siteUrl: 'https://owlat.example',
		};

		expect(await t.action(internal.contacts.confirmationEmail.sendConfirmationEmail, args)).toEqual(
			{ success: true }
		);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			to: 'reader@example.com',
			subject: 'Confirm your subscription to Owlat News',
		});
		expect((sent[0] as { from: string }).from).toContain('news@owlat.example');

		expect(await t.query(internal.contacts.confirmationEmailQueries.getTeamInfo, {})).toEqual({
			name: 'Owlat News',
			defaultFromName: 'Owlat News',
			defaultFromEmail: 'news@owlat.example',
		});
	});
});

describe('a double opt-in mail to a suppressed address', () => {
	async function setup(reason: 'complained' | 'unengaged') {
		vi.stubEnv('SITE_URL', 'https://owlat.example');
		const t = convexTest(schema, modules);
		const contactId = await t.run(async (ctx) => {
			await ctx.db.insert(
				'domains',
				createTestDomain({ domain: 'owlat.example', status: 'verified', lastVerifiedAt: NOW })
			);
			await ctx.db.insert(
				'instanceSettings',
				createTestInstanceSettings({ defaultFromEmail: 'news@owlat.example' })
			);
			await ctx.db.insert(
				'blockedEmails',
				createTestBlockedEmail({ email: 'reader@example.com', reason })
			);
			return await ctx.db.insert(
				'contacts',
				createTestContact({
					email: 'reader@example.com',
					doiStatus: 'pending',
					doiConfirmationToken: 'doi-token',
				})
			);
		});
		const send = () =>
			t.action(internal.contacts.confirmationEmail.sendConfirmationEmail, {
				email: 'Reader@example.com',
				confirmationToken: 'doi-token',
				siteUrl: 'https://owlat.example',
			});
		const resend = () => t.mutation(api.topics.topics.resendDoiConfirmation, { contactId });
		return { send, resend };
	}

	it('is not sent after a complaint, and an admin who sends it again learns that', async () => {
		vi.spyOn(runtimeLog, 'logWarn').mockImplementation(() => undefined);
		const { send, resend } = await setup('complained');
		expect(await send()).toEqual({ success: false });
		expect(sent).toHaveLength(0);
		expect(await resend()).toMatchObject({ success: false });
	});

	it('is sent to somebody who only stopped reading campaigns', async () => {
		const { send } = await setup('unengaged');
		expect(await send()).toEqual({ success: true });
		expect(sent).toHaveLength(1);
	});
});

describe('the language of a double opt-in mail', () => {
	type Mail = { subject: string; content: { lang: string; sections: Array<{ url?: string }> } };

	async function setup(contact?: { language: string }) {
		vi.stubEnv('SITE_URL', 'https://owlat.example');
		vi.stubEnv('OWLAT_DEV_MODE', 'true');
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const formId = await t.run(async (ctx) => {
			await ctx.db.insert(
				'domains',
				createTestDomain({ domain: 'owlat.example', status: 'verified', lastVerifiedAt: NOW })
			);
			await ctx.db.insert(
				'instanceSettings',
				createTestInstanceSettings({
					defaultFromName: 'Owlat News',
					defaultFromEmail: 'news@owlat.example',
				})
			);
			if (contact) {
				const { contactId } = await resolveContact(ctx, {
					channel: 'email',
					identifier: 'reader@example.com',
					source: 'api',
					mode: 'upsert',
				});
				await ctx.db.patch(contactId, contact);
			}
			return await ctx.db.insert('formEndpoints', {
				name: 'Signup',
				fields: [{ key: 'email', label: 'Email', type: 'email', required: true }],
				isActive: true,
				doubleOptIn: true,
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		return { t, formId };
	}

	async function signUp(
		{ t, formId }: Awaited<ReturnType<typeof setup>>,
		fields: Record<string, unknown> = {},
		acceptLanguage?: string
	) {
		const response = await t.fetch(`/forms/${formId}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...(acceptLanguage ? { 'Accept-Language': acceptLanguage } : {}),
			},
			body: JSON.stringify({ email: 'reader@example.com', ...fields }),
		});
		expect(response.status).toBe(200);
	}

	/** Run the newest scheduled confirmation mail and return what it sent. */
	async function sendNewest(t: T): Promise<Mail> {
		const jobs = await t.run(async (ctx) =>
			(await ctx.db.system.query('_scheduled_functions').collect()).filter((job) =>
				job.name.includes('sendConfirmationEmail')
			)
		);
		await t.action(
			internal.contacts.confirmationEmail.sendConfirmationEmail,
			jobs[jobs.length - 1]!.args[0] as never
		);
		return sent[sent.length - 1] as Mail;
	}

	const confirmUrl = (mail: Mail) =>
		new URL(mail.content.sections.find((section) => section.url)!.url!);

	it.each([
		['the page the form is on', { _language: 'de' }, 'en-US,en;q=0.9', undefined, 'de'],
		['a regional tag of that page', { _language: 'de-AT' }, undefined, undefined, 'de'],
		['the page over the contact', { _language: 'en' }, undefined, 'de', 'en'],
		['the contact over the browser', {}, 'en-US,en;q=0.9', 'de', 'de'],
		['the browser', {}, 'fr;q=0.4, de-DE;q=0.8, en;q=0.5', undefined, 'de'],
		['English when nothing is known', {}, undefined, undefined, 'en'],
		['English for a language that is not shipped', { _language: 'fr' }, 'fr', 'fr', 'en'],
		['English for a malformed value', { _language: '<b>' }, ';;q=x,,', '', 'en'],
	] as const)('follows %s', async (_, fields, browser, language, expected) => {
		const h = await setup(language === undefined ? undefined : { language });
		await signUp(h, fields, browser);
		const mail = await sendNewest(h.t);

		expect(mail.content.lang).toBe(expected);
		expect(mail.subject).toBe(
			expected === 'de'
				? 'Bestätige deine Anmeldung bei Owlat News'
				: 'Confirm your subscription to Owlat News'
		);
		// The page behind the link opens in the language of the mail.
		expect(confirmUrl(mail).searchParams.get('lang')).toBe(expected);
	});

	it('keeps the language of the signup when an admin sends the mail again', async () => {
		const h = await setup();
		await signUp(h, { _language: 'de' });
		const contact = await h.t.run((ctx) => ctx.db.query('contacts').first());
		await h.t.mutation(internal.contacts.doiLifecycle.refreshPendingToken, {
			contactId: contact!._id,
			at: Date.now(),
			token: 'resent-token',
			ttlMs: 1000,
			siteUrl: 'https://owlat.example',
		});

		const mail = await sendNewest(h.t);
		expect(confirmUrl(mail).searchParams.get('token')).toBe('resent-token');
		expect(mail.content.lang).toBe('de');
	});

	it("follows the contact's language when no form was involved", async () => {
		const h = await setup({ language: 'de' });
		await h.t.run(async (ctx) => {
			const contact = await ctx.db.query('contacts').first();
			await ctx.db.patch(contact!._id, { doiStatus: 'pending', doiConfirmationToken: 'api-token' });
		});
		await h.t.action(internal.contacts.confirmationEmail.sendConfirmationEmail, {
			email: 'reader@example.com',
			confirmationToken: 'api-token',
			siteUrl: 'https://owlat.example',
		});
		expect((sent[sent.length - 1] as Mail).content.lang).toBe('de');
	});
});
