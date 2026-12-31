/**
 * The mail text an MCP client does not get: security mail and end-to-end
 * encrypted mail, on every tool that could show it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { MailAgentScope } from '@owlat/shared/mailAgentScopes';
import { api } from '../../_generated/api';
import { seedMessage } from '../../mail/__tests__/helpers.testlib';
import { callTool, mailbox, openHarness, type Harness } from './mcpHarness.testlib';

const sessionMock = vi.hoisted(() => ({
	value: { userId: 'user-a', activeOrganizationId: 'org', role: 'editor' },
}));

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual<object>('../../lib/sessionOrganization');
	const session = async () => sessionMock.value;
	return {
		...actual,
		getBetterAuthSessionWithRole: vi.fn(session),
		getMutationContext: vi.fn(session),
		requireOrgMember: vi.fn(session),
	};
});

async function setup(scopes: MailAgentScope[]) {
	const { t, orgId } = await openHarness();
	sessionMock.value = { userId: 'user-a', activeOrganizationId: orgId, role: 'editor' };
	const own = await mailbox(t, orgId, 'user-a', 'a@owlat.test');
	const { token } = await t.mutation(api.mcp.clients.create, {
		label: 'Claude',
		mailboxIds: [own],
		scopes,
	});
	return { t, own, token };
}

async function readBody(t: Harness, token: string, messageId: string) {
	const answer = await callTool(t, token, 'read_thread', { message_id: messageId });
	return answer.body.result.structuredContent.messages[0] as {
		subject: string;
		body: string;
		text_withheld?: string;
	};
}

const CODE = '493817';

describe('security mail', () => {
	const code = {
		subject: `${CODE} is your sign-in code`,
		snippet: `Your sign-in code is ${CODE}`,
		textBodyInline: `Your sign-in code is ${CODE}. It expires in 10 minutes.`,
	};

	it('keeps its text back on every read tool, and says so', async () => {
		const { t, own, token } = await setup(['postbox:read']);
		const id = await seedMessage(t, own, code);
		const read = await callTool(t, token, 'read_thread', { message_id: id });
		const listed = await callTool(t, token, 'list_threads', { mailbox_id: own });
		const found = await callTool(t, token, 'search_mail', { query: 'subject:sign-in' });
		for (const answer of [read, listed, found]) {
			expect(answer.body.result.isError).toBe(false);
			expect(JSON.stringify(answer.body)).not.toContain(CODE);
		}
		expect(await readBody(t, token, id)).toMatchObject({
			body: '',
			text_withheld: 'security_mail',
		});
	});

	it('cannot be guessed at through a text search', async () => {
		const { t, own, token } = await setup(['postbox:read']);
		await seedMessage(t, own, code);
		const guess = await callTool(t, token, 'search_mail', { query: CODE, mailbox_id: own });
		expect(guess.body.result.structuredContent.results).toEqual([]);
	});

	it('is shown to a connection its owner opened it to', async () => {
		const { t, own, token } = await setup(['postbox:read', 'postbox:security-mail']);
		const id = await seedMessage(t, own, code);
		expect((await readBody(t, token, id)).body).toContain(CODE);
	});
});

describe('encrypted mail', () => {
	const sealed = { subject: 'Offer for Juniper', textBodyInline: 'We pay 40.' };
	const seal = (t: Harness, id: Awaited<ReturnType<typeof seedMessage>>) =>
		t.run((ctx) =>
			ctx.db.patch(id, {
				encryptionInfo: {
					isSealed: true,
					algorithm: 'pgp-mime',
					recipientFingerprints: ['A'],
					signingFingerprint: 'B',
				},
			})
		);

	it('keeps subject and text back unless the owner opened it', async () => {
		for (const [scopes, isShown] of [
			[['postbox:read'], false],
			[['postbox:read', 'postbox:sealed-mail'], true],
		] as [MailAgentScope[], boolean][]) {
			const { t, own, token } = await setup(scopes);
			const id = await seedMessage(t, own, sealed);
			await seal(t, id);
			const read = await readBody(t, token, id);
			expect(read.body.includes('We pay 40.')).toBe(isShown);
			expect(read.subject.includes('Juniper')).toBe(isShown);
		}
	});
});

describe('large bodies', () => {
	it('come from file storage in full, under the same rules', async () => {
		const { t, own, token } = await setup(['postbox:read']);
		const store = (text: string) => t.run((ctx) => ctx.storage.store(new Blob([text])));
		const plain = await seedMessage(t, own, { subject: 'Report' });
		const security = await seedMessage(t, own, { subject: 'Hello' });
		const plainId = await store(`${'Numbers. '.repeat(1_000)}The end.`);
		const securityId = await store(`${'Hi. '.repeat(1_000)}Your sign-in code is ${CODE}.`);
		await t.run(async (ctx) => {
			const stored = { textBodyInline: undefined, htmlBodyInline: undefined };
			await ctx.db.patch(plain, { ...stored, textBodyStorageId: plainId });
			await ctx.db.patch(security, { ...stored, textBodyStorageId: securityId });
		});
		expect((await readBody(t, token, plain)).body).toContain('The end.');
		const read = await readBody(t, token, security);
		expect(read).toMatchObject({ body: '', text_withheld: 'security_mail' });
	});
});
