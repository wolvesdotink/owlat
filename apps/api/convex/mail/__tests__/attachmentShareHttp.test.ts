/**
 * The serving route for attachment share links, driven through `t.fetch` so it
 * exercises the real registration in `http.ts`.
 *
 * The backend rules (which tokens resolve, which refuse) are covered in
 * `attachmentShares.test.ts`; what is pinned here is the SHAPE of the answer.
 * A share link is a public token endpoint, and the public-endpoint reference
 * promises those return structured JSON for an invalid or expired token — the
 * refusal must stay a uniform 404 in the `{ error: { category, message } }`
 * envelope, never naming which gate closed.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import schema from '../../schema';
import type { Id } from '../../_generated/dataModel';
import { internal } from '../../_generated/api';
import { ATTACHMENT_SHARE_PATH } from '@owlat/shared/attachmentShares';
import { modules, seedMailbox } from './helpers.testlib';

const sessionMocks = vi.hoisted(() => ({ userId: 'user-A', role: 'owner' as const }));

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn(async () => ({ ...sessionMocks })),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getMutationContext: vi.fn(async () => ({ ...sessionMocks })),
		getBetterAuthSessionWithRole: vi.fn(async () => ({
			...sessionMocks,
			activeOrganizationId: 'org-1',
		})),
	};
});

const TOKEN = 'sharetoken0123456789abcdefghijkl'; // 32 chars, URL alphabet

function setupTest() {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	return t;
}

beforeEach(() => {
	process.env['OWLAT_DEV_MODE'] = 'true';
});

/** A live, `anyone`-scoped share over real stored bytes. */
async function seedLiveShare(t: TestConvex<typeof schema>): Promise<Id<'mailAttachmentShares'>> {
	const mailboxId = await seedMailbox(t);
	const { draftId, storageId } = await t.run(async (ctx) => {
		const now = Date.now();
		const storageId = await ctx.storage.store(new Blob([new Uint8Array([1, 2, 3, 4])]));
		const draftId = await ctx.db.insert('mailDrafts', {
			mailboxId,
			toAddresses: ['b@example.com'],
			ccAddresses: [],
			bccAddresses: [],
			fromAddress: 'a@owlat.test',
			subject: 'Here is the file',
			bodyHtml: '<p>hi</p>',
			attachments: [
				{
					storageId,
					filename: 'huge.zip',
					contentType: 'application/zip',
					size: 4,
					isInline: false,
				},
			],
			state: 'draft' as const,
			lastEditedAt: now,
			createdAt: now,
		});
		return { draftId, storageId };
	});
	const created = await t.mutation(internal.mail.attachmentShares.createShare, {
		draftId,
		storageId,
		token: TOKEN,
		expiryDays: 14,
		scanVerdict: 'clean',
	});
	return created.shareId;
}

describe('GET /attachment-share/{token}', () => {
	it('streams the bytes as a forced download for a live token', async () => {
		const t = setupTest();
		await seedLiveShare(t);

		const res = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, { method: 'GET' });

		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="huge.zip"');
		expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
	});

	it('refuses an unknown token with the structured error envelope, not text/plain', async () => {
		const t = setupTest();
		await seedLiveShare(t);

		const res = await t.fetch(`${ATTACHMENT_SHARE_PATH}nosuchtoken0123456789abcdefghijk`, {
			method: 'GET',
		});

		expect(res.status).toBe(404);
		expect(res.headers.get('Content-Type')).toBe('application/json');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(await res.json()).toEqual({
			error: { category: 'not_found', message: 'Not found' },
		});
	});

	it('answers a revoked token identically to a malformed one', async () => {
		const t = setupTest();
		const shareId = await seedLiveShare(t);
		await t.run(async (ctx) => {
			await ctx.db.patch(shareId, { revokedAt: Date.now() });
		});

		const revoked = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, { method: 'GET' });
		const malformed = await t.fetch(`${ATTACHMENT_SHARE_PATH}%E0%A4%A`, { method: 'GET' });

		expect(revoked.status).toBe(404);
		expect(malformed.status).toBe(404);
		expect(await revoked.json()).toEqual(await malformed.json());
	});

	it('answers a link paused with its mailbox identically to an unknown one', async () => {
		const t = setupTest();
		const shareId = await seedLiveShare(t);
		await t.run(async (ctx) => {
			const share = await ctx.db.get(shareId);
			await ctx.db.patch(share!.mailboxId, { status: 'deleted' });
		});

		const paused = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, { method: 'GET' });
		const unknown = await t.fetch(`${ATTACHMENT_SHARE_PATH}nosuchtoken0123456789abcdefghijk`, {
			method: 'GET',
		});

		expect(paused.status).toBe(404);
		expect(paused.status).toBe(unknown.status);
		expect([...paused.headers]).toEqual([...unknown.headers]);
		expect(await paused.text()).toBe(await unknown.text());
	});
});

// The route follows the common public-token policy
// (lib/publicTokenPolicy.ts). Only a token that can be served gets a bucket of
// its own; anything else spends the bounded failure budget.
describe('GET /attachment-share/{token} rate limits', () => {
	const attacker = { method: 'GET', headers: { 'X-Forwarded-For': '203.0.113.44' } };

	// The limiter reads Date.now(): the failure bucket refills while requests
	// run, and a capability window starts at a random offset into its minute,
	// so on a real clock a slow run can cross a refill and get a 200 where the
	// budget is spent. Only Date is frozen; convex-test still needs real timers.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it('meters invented tokens on the failure budget and still serves a real link', async () => {
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', 'xforwarded');
		const t = setupTest();
		await seedLiveShare(t);

		for (let i = 0; i < 60; i++) {
			const invented = `invented${String(i).padStart(24, '0')}`;
			const res = await t.fetch(`${ATTACHMENT_SHARE_PATH}${invented}`, attacker);
			expect(res.status).toBe(404);
		}
		const next = await t.fetch(`${ATTACHMENT_SHARE_PATH}inventednext0123456789abcdef`, attacker);
		expect(next.status).toBe(429);

		const real = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, attacker);
		expect(real.status).toBe(200);
	});

	it('gives a token no bucket before it can be served', async () => {
		vi.stubEnv('RATE_LIMIT_TRUSTED_PROXY', 'xforwarded');
		const t = setupTest();

		for (let i = 0; i < 40; i++) {
			const res = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, attacker);
			expect(res.status).toBe(404);
		}
		// Had those requests charged this token's bucket, none of its 30 would be left.
		await seedLiveShare(t);
		for (let i = 0; i < 30; i++) {
			const res = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, attacker);
			expect(res.status).toBe(200);
		}
		const over = await t.fetch(`${ATTACHMENT_SHARE_PATH}${TOKEN}`, attacker);
		expect(over.status).toBe(429);
	});
});
