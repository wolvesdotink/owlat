/**
 * What `mail/outbound.dispatchDraft` leaves behind when it must not send: a
 * stale hop, a draft that is gone or no longer pending, and a From the
 * sending mailbox may no longer use. Pinned before the dispatch's decisions
 * moved into `mail/outbound/decision.ts`, so the action is held to the same
 * rows, the same revert and the same blob cleanup.
 */

import { convexTest as baseConvexTest } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { parseMessage } from '@owlat/mail-message';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import schema from '../../schema';
import { internal } from '../../_generated/api';
import type { Doc, Id } from '../../_generated/dataModel';
import { modules } from '../../__tests__/testModulesWithoutNodeActions';
import { seedFolder, seedMessage } from './helpers.testlib';

/** A send is counted against its mailbox's sending limit, in the rate limiter. */
function convexTest(...args: [typeof schema, Record<string, () => Promise<unknown>>]) {
	const t = baseConvexTest(...args);
	rateLimiterTest.register(t);
	return t;
}

type T = ReturnType<typeof convexTest>;

/** Seed a pending plaintext send from alice's mailbox, `from` as its From. */
async function seedDraft(t: T, from = 'alice@a.test', to = 'bob@b.test') {
	return await t.run(async (ctx) => {
		const now = Date.now();
		await ctx.db.insert('instanceSettings', {
			featureFlags: { postbox: true, senderAuthBadges: true },
			createdAt: now,
		});
		const mailboxId = await ctx.db.insert('mailboxes', {
			userId: 'u1',
			organizationId: 'o1',
			address: 'alice@a.test',
			domain: 'a.test',
			status: 'active',
			usedBytes: 0,
			uidValidity: now,
			createdAt: now,
			updatedAt: now,
		});
		await ctx.db.insert('mailFolders', {
			mailboxId,
			name: 'Sent',
			role: 'sent',
			uidValidity: now,
			uidNext: 1,
			highestModseq: 0,
			totalCount: 0,
			unseenCount: 0,
			subscribed: true,
			createdAt: now,
			updatedAt: now,
		});
		return await ctx.db.insert('mailDrafts', {
			mailboxId,
			toAddresses: [to],
			ccAddresses: [],
			bccAddresses: [],
			fromAddress: from,
			subject: 'Hello',
			bodyHtml: '<p>Hi Bob</p>',
			attachments: [],
			state: 'pending_send',
			scheduledSendAt: now + 10_000,
			undoToken: 'tok',
			lastEditedAt: now,
			createdAt: now,
		});
	});
}

async function dispatch(t: T, draftId: Id<'mailDrafts'>, undoToken = 'tok') {
	await t.action(internal.mail.outbound.dispatchDraft, { draftId, undoToken });
	return await t.run(async (ctx) => ({
		draft: await ctx.db.get(draftId),
		sent: await ctx.db.query('mailMessages').collect(),
		blobs: (await ctx.db.system.query('_storage').collect()).length,
	}));
}

describe('mail/outbound · dispatch guards', () => {
	beforeEach(() => {
		vi.stubEnv('INSTANCE_SECRET', 'unit-test-instance-secret-value');
		vi.stubEnv('MTA_INTERNAL_URL', '');
		vi.stubEnv('MTA_API_URL', '');
		vi.stubEnv('MTA_API_KEY', '');
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it('sends a pending draft: the draft goes, one Sent row and its stored copy stay', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		const { draft, sent, blobs } = await dispatch(t, draftId);
		expect(draft).toBeNull();
		expect(sent).toHaveLength(1);
		expect(blobs).toBe(1);
	});

	it('leaves the draft alone when the hop carries a stale undo token', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		const { draft, sent, blobs } = await dispatch(t, draftId, 'older-token');
		expect(draft?.state).toBe('pending_send');
		expect(draft?.undoToken).toBe('tok');
		expect(sent).toHaveLength(0);
		expect(blobs).toBe(0);
	});

	it('does nothing for a draft that is no longer pending', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		await t.run(async (ctx) => ctx.db.patch(draftId, { state: 'draft' }));
		const { draft, sent, blobs } = await dispatch(t, draftId);
		expect(draft?.state).toBe('draft');
		expect(sent).toHaveLength(0);
		expect(blobs).toBe(0);
	});

	it('does nothing for a draft that is gone', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		await t.run(async (ctx) => ctx.db.delete(draftId));
		const { sent, blobs } = await dispatch(t, draftId);
		expect(sent).toHaveLength(0);
		expect(blobs).toBe(0);
	});

	it('reverts to the composer and drops the stored copy when the From is not allowed', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t, 'mallory@a.test');
		const { draft, sent, blobs } = await dispatch(t, draftId);
		expect(draft?.state).toBe('draft');
		expect(sent).toHaveLength(0);
		expect(blobs).toBe(0);
	});
	it('sends an approved send with the threading headers its approval bound', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		const draft = await t.run((ctx) => ctx.db.get(draftId));
		await seedFolder(t, draft!.mailboxId, 'inbox');
		const original = await seedMessage(t, draft!.mailboxId, {
			rfc822MessageId: 'changed-since@example.com',
		});
		await t.run((ctx) =>
			ctx.db.patch(draftId, {
				inReplyToMessageId: original,
				approvedSend: {
					inReplyToHeaderValue: '<approved@example.com>',
					referencesHeaderValue: '<root@example.com> <approved@example.com>',
					sealing: { isSealed: false },
				},
			})
		);
		const { sent } = await dispatch(t, draftId);
		const reply = sent.find((row) => row.inReplyTo !== undefined);
		expect(reply).toMatchObject({
			inReplyTo: 'approved@example.com',
			references: ['root@example.com', 'approved@example.com'],
		});
	});

	it('puts an approved send back in the composer when it would not be sealed as approved', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		await t.run((ctx) =>
			ctx.db.patch(draftId, {
				approvedSend: { sealing: { isSealed: true, keysDigest: 'approved-keys' } },
			})
		);
		const { draft, sent, blobs } = await dispatch(t, draftId);
		expect(draft?.state).toBe('draft');
		expect(draft?.approvedSend).toBeUndefined();
		expect(sent).toHaveLength(0);
		expect(blobs).toBe(0);
	});
});

describe('mail/outbound · an AI client that may no longer send', () => {
	beforeEach(() => {
		vi.stubEnv('INSTANCE_SECRET', 'unit-test-instance-secret-value');
		vi.stubEnv('MTA_INTERNAL_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'mta-key');
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it('gets its email put back before anything is requested for it', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		// Reading an attachment is the first request of a dispatch (the scan).
		await t.run(async (ctx) => {
			const storageId = await ctx.storage.store(new Blob(['notes']));
			await ctx.db.patch(draftId, {
				isUnattendedSend: true,
				attachments: [
					{ storageId, filename: 'a.txt', contentType: 'text/plain', size: 5, isInline: false },
				],
			});
		});
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => Response.json({}));
		const { draft, sent } = await dispatch(t, draftId);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(draft?.state).toBe('draft');
		expect(draft?.isUnattendedSend).toBeUndefined();
		expect(sent).toHaveLength(0);
	});
});

describe('mail/outbound · the MTA intake', () => {
	beforeEach(() => {
		vi.stubEnv('INSTANCE_SECRET', 'unit-test-instance-secret-value');
		vi.stubEnv('MTA_INTERNAL_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'mta-key');
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function intakeBody(t: T, draftId: Id<'mailDrafts'>): Promise<Record<string, unknown>> {
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => Response.json({ contentId: 'c1' }));
		await dispatch(t, draftId);
		const call = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/send/postbox'));
		expect(call).toBeDefined();
		return JSON.parse(String((call![1] as RequestInit).body)) as Record<string, unknown>;
	}

	async function registerDomain(t: T, providerType: string) {
		await t.run(async (ctx) => {
			const now = Date.now();
			await ctx.db.insert('domains', {
				domain: 'a.test',
				status: 'verified',
				dnsRecords: {},
				providerType,
				createdAt: now,
				updatedAt: now,
			});
		});
	}

	it('asks the MTA to hold mail from a domain registered with it rather than send it unsigned', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		await registerDomain(t, 'mta');
		expect(await intakeBody(t, draftId)).toMatchObject({ requireDkimSignature: true });
	});

	it('leaves the requirement off for a domain the MTA does not sign', async () => {
		const t = convexTest(schema, modules);
		const draftId = await seedDraft(t);
		await registerDomain(t, 'ses');
		expect(await intakeBody(t, draftId)).not.toHaveProperty('requireDkimSignature');
	});
});

describe('mail/outbound · what the recipients of an unsealed message get', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubEnv('INSTANCE_SECRET', 'unit-test-instance-secret-value');
		vi.stubEnv('MTA_INTERNAL_URL', 'https://mta.test');
		vi.stubEnv('MTA_API_KEY', 'mta-key');
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	/** An MTA that keeps uploads and reports the message each accepted post sends. */
	function fakeMta(
		uploadStatus: () => number = () => 200,
		/** The status per recipient, or null for a connection that breaks. */
		postStatus: (to: string) => number | null = () => 200
	) {
		const contents: string[] = [];
		const posts: Array<{ to: string; messageId: string; html: string; mime?: string }> = [];
		const sealed: string[] = [];
		let uploads = 0;
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			if (String(url).includes('/scan/')) return Response.json({ clean: true });
			const body = JSON.parse(String(init?.body)) as Record<string, string>;
			if (!String(url).endsWith('/send/content')) {
				const { to, messageId, html, contentId } = body as Record<string, string>;
				const mime = contentId === undefined ? undefined : contents[Number(contentId)];
				posts.push({ to: to!, messageId: messageId!, html: html!, mime });
				if (body['sealedMimeBase64']) sealed.push(body['sealedMimeBase64']);
				const answer = postStatus(to!);
				if (answer === null) throw new TypeError('fetch failed');
				if (answer !== 200) return new Response('no', { status: answer });
				return Response.json({ success: true });
			}
			uploads += 1;
			const status = uploadStatus();
			if (status !== 200) return new Response('no', { status });
			contents.push(Buffer.from(body['mimeBase64']!, 'base64').toString('latin1'));
			return Response.json({ contentId: String(contents.length - 1) });
		});
		return { posts, sealed, uploads: () => uploads };
	}

	async function seedFullDraft(t: T) {
		const draftId = await seedDraft(t);
		await t.run(async (ctx) => {
			const store = (content: string, type: string) =>
				ctx.storage.store(new Blob([content], { type }));
			await ctx.db.patch(draftId, {
				ccAddresses: ['carol@b.test'],
				bccAddresses: ['secret@c.test'],
				bodyHtml: '<p>Hi <img data-inline-cid="logo@owlat"></p>',
				attachments: [
					{
						storageId: await store('%PDF-1', 'application/pdf'),
						filename: 'Angebot März.pdf',
						contentType: 'application/pdf',
						size: 6,
						isInline: false,
					},
					{
						storageId: await store('PNG', 'image/png'),
						filename: 'logo.png',
						contentType: 'image/png',
						size: 3,
						isInline: true,
						contentId: 'logo@owlat',
					},
				],
			});
		});
		return draftId;
	}
	const outboundOf = async (t: T) =>
		(await t.run((ctx) => ctx.db.query('mailMessages').first()))!.outbound!;

	it("follows the brand kit's light-only setting in a design, or what its owner approved", async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta();
		await t.run((ctx) =>
			ctx.db.insert('instanceSettings', {
				brandKit: { isLightOnly: true },
				createdAt: 1,
				updatedAt: 1,
			})
		);
		const design = {
			composerMode: 'full' as const,
			bodyHtml: '',
			bodyBlocks: JSON.stringify([
				{ id: 'b', type: 'button', content: { text: 'Open', url: 'https://example.com' } },
			]),
		};
		const htmlOf = async (patch: Partial<Doc<'mailDrafts'>>) => {
			const draftId = await seedDraft(t);
			await t.run((ctx) => ctx.db.patch(draftId, { ...design, ...patch }));
			await dispatch(t, draftId);
			return mta.posts[mta.posts.length - 1]!.html;
		};
		expect(await htmlOf({})).toContain('content="light only"');
		const approved = await htmlOf({
			approvedSend: { isLightOnly: false, sealing: { isSealed: false } },
		});
		expect(approved).toContain('prefers-color-scheme');
	});

	it('is the message in the Sent folder: files, inline images and every visible recipient', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta();
		const { sent } = await dispatch(t, await seedFullDraft(t));

		expect(mta.posts.map((post) => post.to)).toEqual([
			'bob@b.test',
			'carol@b.test',
			'secret@c.test',
		]);
		expect(mta.uploads()).toBe(1);
		for (const { mime } of mta.posts) {
			const received = parseMessage(mime ?? '');
			expect(received.messageId).toBe(`<${sent[0]!.rfc822MessageId}>`);
			expect(received.to).toMatchObject({ text: 'bob@b.test' });
			expect(received.cc).toMatchObject({ text: 'carol@b.test' });
			expect(mime).not.toContain('secret@c.test');
			expect(received.html).toContain('cid:logo@owlat');
			expect(
				received.attachments.map((part) => [part.filename, part.content.toString(), part.contentId])
			).toEqual([
				['logo.png', 'PNG', 'logo@owlat'],
				['Angebot März.pdf', '%PDF-1', undefined],
			]);
		}
	});

	it('waits for an MTA that cannot take the finished message yet, then sends it whole', async () => {
		const t = convexTest(schema, modules);
		let status = 404;
		const mta = fakeMta(() => status);
		await dispatch(t, await seedFullDraft(t));
		expect(mta.posts).toEqual([]);
		expect((await outboundOf(t)).state).toBe('queued');

		status = 200;
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(mta.posts.map((post) => post.to)).toEqual([
			'bob@b.test',
			'carol@b.test',
			'secret@c.test',
		]);
		const received = parseMessage(mta.posts[0]!.mime ?? '');
		expect(received.attachments).toHaveLength(2);
		expect(mta.posts[0]!.html).toBe(received.html);
	});

	it('tells the author when the MTA never took it', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta(() => 503);
		await dispatch(t, await seedFullDraft(t));
		await t.finishAllScheduledFunctions(vi.runAllTimers);

		expect(mta.uploads()).toBe(8);
		expect(mta.posts).toEqual([]);
		const outbound = await outboundOf(t);
		expect(outbound.state).toBe('failed');
		expect(outbound.recipients[0]).toMatchObject({ errorCode: 'MTA_UNAVAILABLE' });
	});

	it('keeps a reply back too, since that MTA would send it without its thread', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta(() => 404);
		const draftId = await seedDraft(t);
		await t.run((ctx) =>
			ctx.db.patch(draftId, {
				approvedSend: {
					inReplyToHeaderValue: '<a@example.com>',
					referencesHeaderValue: '<a@example.com>',
					sealing: { isSealed: false },
				},
			})
		);
		await dispatch(t, draftId);
		expect(mta.posts).toEqual([]);
		expect((await outboundOf(t)).state).toBe('queued');
	});

	it('lets an MTA without the upload compose a plain message to one person', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta(() => 404);
		await dispatch(t, await seedDraft(t));
		expect(mta.posts).toEqual([expect.objectContaining({ to: 'bob@b.test', mime: undefined })]);
		expect(mta.posts[0]!.html).toContain('Hi Bob');
	});

	it.each([429, 503, 409, null])(
		'waits for an MTA that answers a post with %s, for that recipient alone',
		async (busy) => {
			const t = convexTest(schema, modules);
			let carol: number | null = busy;
			const mta = fakeMta(undefined, (to) => (to === 'carol@b.test' ? carol : 200));
			await dispatch(t, await seedFullDraft(t));
			expect((await outboundOf(t)).recipients.map((r) => r.state)).toEqual([
				'queued',
				'queued',
				'queued',
			]);

			carol = 200;
			await t.finishAllScheduledFunctions(vi.runAllTimers);
			expect(mta.posts.map((post) => post.to)).toEqual([
				'bob@b.test',
				'carol@b.test',
				'secret@c.test',
				'carol@b.test',
			]);
			// The MTA drops a second copy by this id, so both posts have to carry it.
			expect(mta.posts[3]!.messageId).toBe(mta.posts[1]!.messageId);
			expect(mta.posts[3]!.mime).toBe(mta.posts[1]!.mime);
			expect((await outboundOf(t)).state).toBe('queued');
		}
	);

	it('keeps to the waiting recipients when the MTA then refuses the upload too', async () => {
		const t = convexTest(schema, modules);
		const uploads = [200, 503];
		let carol = 503;
		const mta = fakeMta(
			() => uploads.shift() ?? 200,
			(to) => (to === 'carol@b.test' ? carol : 200)
		);
		await dispatch(t, await seedFullDraft(t));
		carol = 200;
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(mta.uploads()).toBe(3);
		expect(mta.posts.slice(3).map((post) => post.to)).toEqual(['carol@b.test']);
	});

	it('fails only the recipients the MTA never took, after about an hour', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta(undefined, (to) => (to === 'carol@b.test' ? 503 : 200));
		await dispatch(t, await seedFullDraft(t));
		await t.finishAllScheduledFunctions(vi.runAllTimers);

		expect(mta.posts.filter((post) => post.to === 'carol@b.test')).toHaveLength(8);
		expect(mta.posts).toHaveLength(10);
		const [bob, carol, secret] = (await outboundOf(t)).recipients;
		expect(carol).toMatchObject({ state: 'failed', errorCode: 'MTA_UNAVAILABLE' });
		expect(carol!.bounceMessage).toContain('did not accept the message (503)');
		expect([bob!.state, secret!.state]).toEqual(['queued', 'queued']);
	});

	it('does not wait on a refusal of the message itself', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta(undefined, () => 403);
		await dispatch(t, await seedDraft(t));
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(mta.posts).toHaveLength(1);
		expect((await outboundOf(t)).state).toBe('bounced');
	});

	it('sends a waiting sealed message again exactly as it was sealed', async () => {
		const t = convexTest(schema, modules);
		const mta = fakeMta(undefined, () => 200);
		await dispatch(t, await seedDraft(t));
		const mime = [
			'From: alice@a.test',
			'Subject: ...',
			'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"',
			'',
			'--b\r\nContent-Type: application/octet-stream\r\n\r\nciphertext\r\n--b--\r\n',
		].join('\r\n');
		const mailMessageId = await t.run(async (ctx) => {
			const row = (await ctx.db.query('mailMessages').first())!;
			await ctx.db.patch(row._id, {
				rawStorageId: await ctx.storage.store(new Blob([mime])),
				encryptionInfo: {
					isSealed: true,
					algorithm: 'pgp-mime',
					recipientFingerprints: ['AA'],
					signingFingerprint: 'BB',
				},
			});
			return row._id;
		});
		await t.action(internal.mail.outbound.retryMtaDispatch, { mailMessageId, attempt: 1 });
		expect(mta.uploads()).toBe(1);
		expect(mta.posts).toHaveLength(2);
		expect(mta.sealed.map((b64) => Buffer.from(b64, 'base64').toString())).toEqual([mime]);
	});
});
