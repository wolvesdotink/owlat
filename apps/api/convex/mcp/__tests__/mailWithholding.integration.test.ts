/**
 * The mail text an MCP client does not get: security mail and end-to-end
 * encrypted mail, on every tool that could show it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { MailAgentScope } from '@owlat/shared/mailAgentScopes';
import { api } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import { enableFeatures } from '../../__tests__/factories';
import { seedMessage } from '../../mail/__tests__/helpers.testlib';
import { callTool, drafts, mailbox, openHarness, type Harness } from './mcpHarness.testlib';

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

const seal = (t: Harness, id: Id<'mailMessages'>) =>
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

describe('encrypted mail', () => {
	const sealed = { subject: 'Offer for Juniper', textBodyInline: 'We pay 40.' };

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

describe('a list of conversations', () => {
	it('blanks a code whose mail only says further down what it is', async () => {
		const { t, own, token } = await setup(['postbox:read']);
		await seedMessage(t, own, {
			subject: `Hello ${CODE}`,
			snippet: 'Hello',
			textBodyInline: `${'Hi. '.repeat(100)}Your sign-in code is ${CODE}.`,
		});
		const listed = await callTool(t, token, 'list_threads', { mailbox_id: own });
		expect(listed.body.result.structuredContent.threads).toHaveLength(1);
		expect(JSON.stringify(listed.body)).not.toContain(CODE);
	});
});

describe('attachment names of encrypted mail', () => {
	it.each(['filename:juniper', '-filename:zebra'])(
		'cannot be guessed at with %s',
		async (query) => {
			const { t, own, token } = await setup(['postbox:read']);
			const id = await seedMessage(t, own, {
				subject: 'Offer',
				attachments: [
					{ filename: 'juniper.pdf', contentType: 'application/pdf', size: 9, partIndex: '0' },
				],
			});
			await seal(t, id);
			const found = await callTool(t, token, 'search_mail', { query, mailbox_id: own });
			expect(found.body.result.isError).toBe(false);
			expect(found.body.result.structuredContent.results).toEqual([]);
		}
	);
});

describe('drafts', () => {
	const SECRET = 'Juniper';

	async function draftAnswers(t: Harness, token: string, own: Id<'mailboxes'>, draftId: string) {
		const listed = await callTool(t, token, 'list_drafts', { mailbox_id: own });
		const read = await callTool(t, token, 'read_draft', { draft_id: draftId });
		expect(listed.body.result.structuredContent.drafts).toHaveLength(1);
		return JSON.stringify([listed.body, read.body]);
	}

	/** The composer's own calls for a reply to, or a forward of, a message. */
	async function memberDraft(
		t: Harness,
		own: Id<'mailboxes'>,
		kind: 'reply' | 'forward',
		messageId: Id<'mailMessages'>,
		quoted: { subject: string; body: string }
	) {
		const { draftId } = await t.mutation(api.mail.drafts.create, {
			mailboxId: own,
			...(kind === 'reply'
				? { inReplyToMessageId: messageId }
				: { expectedAttachments: [{ kind: 'forward' as const, messageId }] }),
		});
		await t.mutation(api.mail.drafts.update, {
			draftId: draftId!,
			subject: `Re: ${quoted.subject}`,
			bodyHtml: `<p>See below</p><div class="gmail_quote">${quoted.body}</div>`,
		});
		return draftId!;
	}

	it.each(['reply', 'forward'] as const)(
		'of the member (%s) keep back the mail they quote',
		async (kind) => {
			const { t, own, token } = await setup(['postbox:read']);
			const quoted = { subject: `Offer for ${SECRET}`, body: `${SECRET} pays 40.` };
			const id = await seedMessage(t, own, { subject: quoted.subject });
			await seal(t, id);
			const draftId = await memberDraft(t, own, kind, id, quoted);
			expect(await draftAnswers(t, token, own, draftId)).not.toContain(SECRET);
		}
	);

	it('that forward a sign-in code keep it back', async () => {
		const { t, own, token } = await setup(['postbox:read']);
		const quoted = { subject: 'Your account', body: `Your sign-in code is ${CODE}.` };
		const id = await seedMessage(t, own, { subject: quoted.subject, textBodyInline: quoted.body });
		const draftId = await memberDraft(t, own, 'forward', id, quoted);
		expect(await draftAnswers(t, token, own, draftId)).not.toContain(CODE);
	});

	it.each(['reply', 'forward'] as const)(
		'of the member (%s) that quote ordinary mail are shown',
		async (kind) => {
			const { t, own, token } = await setup(['postbox:read']);
			const quoted = { subject: 'Lunch', body: 'Noon on Friday?' };
			const id = await seedMessage(t, own, { subject: quoted.subject });
			const draftId = await memberDraft(t, own, kind, id, quoted);
			const shown = await draftAnswers(t, token, own, draftId);
			expect(shown).toContain('Lunch');
			expect(shown).toContain('Noon on Friday?');
		}
	);

	it('of the connection do not take over a subject it may not see', async () => {
		const { t, own } = await setup(['postbox:read']);
		await enableFeatures(t, ['mail.mcpUnattended']);
		const { token } = await t.mutation(api.mcp.clients.create, {
			label: 'Writer',
			mailboxIds: [own],
			scopes: ['postbox:read', 'postbox:draft'],
			unattendedScopes: ['postbox:draft'],
		});
		const id = await seedMessage(t, own, { subject: `Offer for ${SECRET}` });
		await seal(t, id);
		const reply = (subject: string) =>
			callTool(t, token, 'create_draft', {
				mailbox_id: own,
				to: ['mia@example.com'],
				subject,
				body: 'Hi',
				in_reply_to_message_id: id,
			});
		const refused = await reply('');
		expect(refused.body.result.isError).toBe(true);
		expect(JSON.stringify(refused.body)).not.toContain(SECRET);
		expect(await drafts(t)).toEqual([]);
		await reply('Your offer');
		expect((await drafts(t))[0]!.subject).toBe('Your offer');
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
