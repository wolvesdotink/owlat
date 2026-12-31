/**
 * Email an MCP client sends without its owner approving it: when it may, what
 * still waits for the owner, and what stops one before it leaves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailAgentWriteScope } from '@owlat/shared/mailAgentScopes';
import { api, internal } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import { enableFeatures } from '../../__tests__/factories';
import { seedFolder } from '../../mail/__tests__/helpers.testlib';
import {
	callTool,
	drafts,
	mailbox,
	openHarness,
	pendingRows,
	structured,
	type Harness,
} from './mcpHarness.testlib';

type Session = { userId: string; activeOrganizationId: string; role: 'editor' } | null;
const sessionMock = vi.hoisted(() => ({ value: null as unknown }));

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual<object>('../../lib/sessionOrganization');
	const session = async () => sessionMock.value;
	const required = async () => {
		if (!sessionMock.value) throw new Error('no session');
		return sessionMock.value;
	};
	return {
		...actual,
		getBetterAuthSessionWithRole: vi.fn(session),
		getMutationContext: vi.fn(required),
		requireOrgMember: vi.fn(required),
	};
});

const NOW = Date.UTC(2027, 0, 4, 9);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});
afterEach(() => {
	vi.useRealTimers();
});

/** A client that writes and sends without asking, and a way to act as its owner. */
async function sender(unattendedScopes: MailAgentWriteScope[] = ['postbox:draft', 'postbox:send']) {
	const { t, orgId } = await openHarness();
	const owner: Session = { userId: 'user-a', activeOrganizationId: orgId, role: 'editor' };
	/** Everything outside this runs as the client does: without a session. */
	const asOwner = async <T>(run: () => Promise<T>): Promise<T> => {
		sessionMock.value = owner;
		try {
			return await run();
		} finally {
			sessionMock.value = null;
		}
	};
	const mailboxId = await mailbox(t, orgId, 'user-a', 'a@owlat.test');
	await seedFolder(t, mailboxId, 'sent');
	await enableFeatures(t, ['mail.mcpUnattended']);
	const { clientId, token } = await asOwner(() =>
		t.mutation(api.mcp.clients.create, {
			label: 'Claude',
			mailboxIds: [mailboxId],
			scopes: ['postbox:read', 'postbox:draft', 'postbox:send'],
			unattendedScopes,
		})
	);
	const write = async (to: string[] = ['mia@example.com']) =>
		structured(
			await callTool(t, token, 'create_draft', {
				mailbox_id: mailboxId,
				to,
				subject: 'Terms',
				body: 'Net 30',
			})
		).draft_id as Id<'mailDrafts'>;
	const send = (draftId: Id<'mailDrafts'>, extra: Record<string, unknown> = {}) =>
		callTool(t, token, 'send_draft', { draft_id: draftId, ...extra });
	return { t, asOwner, clientId, write, send };
}

const recipients = (count: number) =>
	Array.from({ length: count }, (_, i) => `person-${i}@example.com`);

/** What the dispatch hop does last: make the queued draft sent mail, or put it back. */
async function leave(t: Harness, draftId: Id<'mailDrafts'>) {
	const rawStorageId = await t.run((ctx) => ctx.storage.store(new Blob(['raw'])));
	const draft = (await t.run((ctx) => ctx.db.get(draftId)))!;
	return t.mutation(internal.mail.draftLifecycle.commitSent, {
		draftId,
		expectedUndoToken: draft.undoToken!,
		input: {
			to: 'sent',
			at: Date.now(),
			context: {
				rawStorageId,
				rawSize: 3,
				rfc822MessageId: 'sent-1@owlat.test',
				references: [],
				bodyHtml: draft.bodyHtml,
				attachmentsMeta: [],
			},
		},
	});
}

describe('a client allowed to send without asking', () => {
	it('sends its draft for its owner after a minute, with no approval and no session', async () => {
		const { t, write, send } = await sender();
		const draftId = await write();
		expect(structured(await send(draftId))).toEqual({
			status: 'done',
			sends_at: new Date(NOW + 60_000).toISOString(),
		});
		expect((await drafts(t))[0]).toMatchObject({
			state: 'pending_send',
			scheduledSendAt: NOW + 60_000,
			sentByUserId: 'user-a',
		});
		expect(await pendingRows(t)).toEqual([]);
		expect(await leave(t, draftId)).toMatchObject({ ok: true });
		expect(await drafts(t)).toEqual([]);
	});

	it('schedules one for the time it names', async () => {
		const { t, write, send } = await sender();
		await send(await write(), { send_at: '2027-01-05T08:00:00Z' });
		expect((await drafts(t))[0]).toMatchObject({
			state: 'scheduled',
			scheduledSendAt: Date.UTC(2027, 0, 5, 8),
		});
	});

	it('keeps the minute even when it names an earlier time', async () => {
		const { t, write, send } = await sender();
		const answer = await send(await write(), { send_at: new Date(NOW + 1000).toISOString() });
		expect(structured(answer)).toEqual({
			status: 'done',
			sends_at: new Date(NOW + 60_000).toISOString(),
		});
		expect((await drafts(t))[0]!.scheduledSendAt).toBe(NOW + 60_000);
	});

	it('does not ask about a recipient whose key nobody has looked up, and claims no consent', async () => {
		const { t, write, send } = await sender();
		await enableFeatures(t, ['sealedMail']);
		expect(structured(await send(await write())).status).toBe('done');
		// Dispatch refuses the send without that consent if a key turns up.
		expect((await drafts(t))[0]).toMatchObject({
			state: 'pending_send',
			isUnsealedSendAllowed: false,
		});
	});

	it('reaches only so many recipients an hour', async () => {
		const { write, send } = await sender();
		const [first, second] = [await write(recipients(30)), await write(recipients(30))];
		expect(structured(await send(first)).status).toBe('done');
		const refused = (await send(second)).body.result;
		expect(refused.isError).toBe(true);
		expect(refused.content[0].text).toMatch(/reached its limit/);
	});
});

describe('a send still waits for the owner', () => {
	async function expectWaiting(t: Harness, answer: Awaited<ReturnType<typeof callTool>>) {
		expect(structured(answer).status).toBe('pending');
		expect((await drafts(t))[0]!.state).toBe('draft');
	}

	it('when only other changes run without asking', async () => {
		const { t, write, send } = await sender(['postbox:draft']);
		await expectWaiting(t, await send(await write()));
	});

	it('when the owner changed the draft themselves', async () => {
		const { t, asOwner, write, send } = await sender();
		const draftId = await write();
		await asOwner(() => t.mutation(api.mail.drafts.update, { draftId, subject: 'Terms, but' }));
		await expectWaiting(t, await send(draftId));
	});

	it('when the draft does not name the client that wrote it', async () => {
		const { t, clientId, write, send } = await sender();
		const draftId = await write();
		// As the previous release left it: known only by the approved action.
		await t.run(async (ctx) => {
			const draft = (await ctx.db.get(draftId))!;
			const client = (await ctx.db.get(clientId))!;
			await ctx.db.patch(draftId, { createdByMcpClientId: undefined });
			await ctx.db.insert('mcpPendingActions', {
				organizationId: client.organizationId,
				clientId,
				userId: client.userId,
				mailboxId: draft.mailboxId,
				action: { tool: 'create_draft', to: [], cc: [], subject: 'Terms', body: 'Net 30' },
				status: 'approved',
				resultDraftId: draftId,
				createdAt: NOW,
				expiresAt: NOW,
			});
		});
		await expectWaiting(t, await send(draftId));
	});

	it('when it has more recipients than the limit ever lets through', async () => {
		const { t, write, send } = await sender();
		const draftId = await write(recipients(50));
		await t.run((ctx) => ctx.db.patch(draftId, { ccAddresses: ['one-more@example.com'] }));
		await expectWaiting(t, await send(draftId));
	});

	it.each(['trusted', 'keyChanged'] as const)(
		'when the recipient has a key (%s) it cannot be encrypted to',
		async (outcome) => {
			const { t, write, send } = await sender();
			await enableFeatures(t, ['sealedMail']);
			await t.run((ctx) =>
				ctx.db.insert('recipientKeys', {
					address: 'mia@example.com',
					domain: 'example.com',
					outcome,
					pinnedPublicKeyArmored: 'KEY',
					pinnedFingerprint: 'FPR-MIA',
					expiresAt: NOW + 24 * 60 * 60 * 1000,
					discoveredAt: NOW,
					updatedAt: NOW,
				})
			);
			await expectWaiting(t, await send(await write()));
		}
	);
});

describe('pausing every client', () => {
	it('leaves one that has already ended as it is', async () => {
		const { t, asOwner, clientId } = await sender();
		await t.run((ctx) => ctx.db.patch(clientId, { expiresAt: NOW }));
		expect(await asOwner(() => t.mutation(api.mcp.clients.pauseAll, {}))).toEqual({ paused: 0 });
		expect((await t.run((ctx) => ctx.db.get(clientId)))!.pausedAt).toBeUndefined();
	});
});

describe('an email on its way goes back to Drafts', () => {
	type Setup = Awaited<ReturnType<typeof sender>>;
	const STOPS: [string, (setup: Setup) => Promise<unknown>][] = [
		[
			'when its client is paused',
			({ t, asOwner, clientId }) =>
				asOwner(() => t.mutation(api.mcp.clients.setPaused, { clientId, isPaused: true })),
		],
		[
			'when its client is revoked',
			({ t, asOwner, clientId }) => asOwner(() => t.mutation(api.mcp.clients.revoke, { clientId })),
		],
		[
			'when its client has to ask again',
			({ t, asOwner, clientId }) =>
				asOwner(() =>
					t.mutation(api.mcp.clients.update, { clientId, unattendedScopes: ['postbox:draft'] })
				),
		],
		[
			'when the workspace no longer allows acting without asking',
			({ t }) =>
				t.run(async (ctx) => {
					const flags = await ctx.db.query('featureFlagSettings').first();
					const legacy = await ctx.db.query('instanceSettings').first();
					if (flags) {
						await ctx.db.patch(flags._id, {
							featureFlags: { ...flags.featureFlags, 'mail.mcpUnattended': false },
						});
					}
					if (legacy) {
						await ctx.db.patch(legacy._id, {
							featureFlags: { ...legacy.featureFlags, 'mail.mcpUnattended': false },
						});
					}
				}),
		],
	];

	it.each(STOPS)('%s', async (_name, stop) => {
		const setup = await sender();
		const draftId = await setup.write();
		await setup.send(draftId);
		await stop(setup);
		expect(await leave(setup.t, draftId)).toMatchObject({ ok: false, reason: 'agent_stopped' });
		const draft = (await drafts(setup.t))[0]!;
		expect(draft.state).toBe('draft');
		expect(draft.isUnattendedSend).toBeUndefined();
	});

	it('and dispatch learns it before it contacts a recipient’s server', async () => {
		const { t, asOwner, clientId, write, send } = await sender();
		const draftId = await write();
		await send(draftId);
		const isRefused = () => t.query(internal.mail.draftLifecycle.isAgentSendRefused, { draftId });
		expect(await isRefused()).toBe(false);
		await asOwner(() => t.mutation(api.mcp.clients.setPaused, { clientId, isPaused: true }));
		expect(await isRefused()).toBe(true);
	});

	it('but one the owner approved leaves after a pause', async () => {
		const { t, asOwner, clientId, write, send } = await sender(['postbox:draft']);
		const draftId = await write();
		const { action_id: actionId } = structured(await send(draftId));
		await asOwner(async () => {
			const card = (await t.query(api.mcp.actions.getReview, { actionId }))!;
			await t.mutation(api.mcp.actions.approve, { actionId, reviewDigest: card.reviewDigest! });
			await t.mutation(api.mcp.clients.setPaused, { clientId, isPaused: true });
		});
		expect(await leave(t, draftId)).toMatchObject({ ok: true });
	});
});
