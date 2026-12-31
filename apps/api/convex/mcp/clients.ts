/**
 * MCP clients: the per-member tokens an external AI client uses on Postbox
 * mail, what each may do (`mcp/permissions.ts`), and the lookup that turns a
 * presented token into a client.
 *
 * A member manages only their own clients, and may change one after it was
 * made: the token stays, and what it may do applies from its next call on. The plaintext token is returned
 * once, by `create`, and only its SHA-256 hash is kept.
 */

import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import type { MailAgentScope, MailAgentWriteScope } from '@owlat/shared/mailAgentScopes';
import { internal } from '../_generated/api';
import { internalMutation } from '../lib/writeFence';
import { isFeatureEnabled } from '../lib/featureFlags';
import type { MutationSessionContext } from '../lib/sessionOrganization';
import { randomToken } from '../lib/randomToken';
import { rateLimiter } from '../lib/rateLimiter';
import { validateStringLength } from '../lib/inputGuards';
import { throwInvalidInput, throwInvalidState, throwNotFound } from '../_utils/errors';
import { hashApiKey } from '../auth/apiKeyAuth';
import { isClientExpired, loadMcpEligibleMailboxes } from './access';
import { mcpMutation, mcpQuery } from './_helpers';
import { MCP_TOKEN_PREFIX } from './protocol';
import { cancelOutOfReach, cancelPendingForClient } from './actions';
import { accessLevelOf, scopesOf } from './permissions';
import {
	mailAgentScopeValidator,
	mailAgentWriteScopeValidator,
	mcpClientAccessValidator,
} from '../lib/validators/mcp';

const LABEL_MAX = 80;
const MAILBOXES_MAX = 10;
/** Alphanumeric characters after the prefix: about 256 random bits. */
const TOKEN_RANDOM_CHARS = 43;
/** Shown in Settings so the member can tell tokens apart. */
const TOKEN_PREFIX_SHOWN = MCP_TOKEN_PREFIX.length + 6;
/** `lastUsedAt` moves at most this often, so a busy client does not write per call. */
const LAST_USED_GRANULARITY_MS = 60_000;
/** A client in use has its activity log trimmed this often (`mcp/activity.ts`). */
const TRIM_INTERVAL_MS = 10 * 60_000;

/** A client row as Settings shows it: never the hash. */
function toPublicClient(
	client: Doc<'mcpClients'>,
	eligible: ReadonlyMap<Id<'mailboxes'>, Doc<'mailboxes'>>
) {
	return {
		_id: client._id,
		label: client.label,
		tokenPrefix: client.tokenPrefix,
		access: client.access,
		scopes: scopesOf(client),
		unattendedScopes: client.unattendedScopes ?? [],
		mailboxes: client.mailboxIds.map((mailboxId) => {
			const mailbox = eligible.get(mailboxId);
			// A mailbox the member lost access to stays listed, marked, so the
			// row explains why the client no longer sees it.
			return mailbox
				? { mailboxId, address: mailbox.address, isAvailable: true }
				: { mailboxId, address: null, isAvailable: false };
		}),
		createdAt: client.createdAt,
		...(client.lastUsedAt !== undefined ? { lastUsedAt: client.lastUsedAt } : {}),
		...(client.pausedAt !== undefined ? { pausedAt: client.pausedAt } : {}),
		...(client.expiresAt !== undefined ? { expiresAt: client.expiresAt } : {}),
		...(client.revokedAt !== undefined ? { revokedAt: client.revokedAt } : {}),
	};
}

// authz: self-scope — the caller's own clients, read by their userId.
// token-safe: projects through toPublicClient, which drops tokenHash.
export const list = mcpQuery({
	args: {},
	handler: async (ctx, _args, session) => {
		const rows = await ctx.db
			.query('mcpClients')
			.withIndex('by_user_and_org', (q) =>
				q.eq('userId', session.userId).eq('organizationId', session.activeOrganizationId)
			)
			.order('desc')
			.take(100);
		const eligible = await loadMcpEligibleMailboxes(
			ctx,
			session.userId,
			session.activeOrganizationId
		);
		const byId = new Map(eligible.map((mailbox) => [mailbox._id, mailbox]));
		return rows.map((row) => toPublicClient(row, byId));
	},
});

function checkedLabel(raw: string): string {
	const label = raw.trim();
	if (!label) throwInvalidInput('Name required');
	validateStringLength(label, LABEL_MAX, 'Name');
	return label;
}

/** The chosen mailboxes, each one the member can open in their own Postbox. */
async function checkedMailboxes(
	ctx: MutationCtx,
	session: MutationSessionContext,
	raw: readonly Id<'mailboxes'>[]
): Promise<Id<'mailboxes'>[]> {
	const mailboxIds = [...new Set(raw)];
	if (mailboxIds.length === 0) throwInvalidInput('Choose at least one mailbox');
	if (mailboxIds.length > MAILBOXES_MAX) {
		throwInvalidInput(`Choose at most ${MAILBOXES_MAX} mailboxes`);
	}
	const eligible = new Set(
		(await loadMcpEligibleMailboxes(ctx, session.userId, session.activeOrganizationId)).map(
			(mailbox) => mailbox._id
		)
	);
	// The same answer for a missing mailbox and someone else's, so the
	// refusal does not confirm that an id exists.
	if (mailboxIds.some((id) => !eligible.has(id))) throwNotFound('Mailbox');
	return mailboxIds;
}

/**
 * The permission fields of a client row. What runs without asking must be
 * something the client may do at all, and gets new entries only while the
 * workspace allows that.
 */
async function checkedPermissions(
	ctx: MutationCtx,
	wanted: { scopes: readonly MailAgentScope[]; unattended: readonly MailAgentWriteScope[] },
	current: readonly MailAgentWriteScope[] = []
) {
	const scopes = [...new Set(wanted.scopes)];
	if (!scopes.includes('postbox:read')) throwInvalidInput('A connection must be able to read mail');
	const unattendedScopes = [...new Set(wanted.unattended)];
	if (unattendedScopes.some((scope) => !scopes.includes(scope))) {
		throwInvalidInput('Only something the connection may do can run without asking');
	}
	const isWider = unattendedScopes.some((scope) => !current.includes(scope));
	if (isWider && !(await isFeatureEnabled(ctx, 'mail.mcpUnattended'))) {
		throwInvalidInput('An admin has not allowed AI clients to act without asking');
	}
	return { scopes, unattendedScopes, access: accessLevelOf(scopes) };
}

function checkedExpiry(expiresAt: number): number {
	if (expiresAt <= Date.now()) throwInvalidInput('The end date must be in the future');
	return expiresAt;
}

// all-members: any member may connect an AI client, and only to mailboxes they can already read.
export const create = mcpMutation({
	args: {
		label: v.string(),
		mailboxIds: v.array(v.id('mailboxes')),
		// What a page of the previous release sends instead of `scopes`. With
		// neither, the client only reads.
		access: v.optional(mcpClientAccessValidator),
		scopes: v.optional(v.array(mailAgentScopeValidator)),
		unattendedScopes: v.optional(v.array(mailAgentWriteScopeValidator)),
		expiresAt: v.optional(v.number()),
	},
	handler: async (ctx, args, session) => {
		const label = checkedLabel(args.label);
		const mailboxIds = await checkedMailboxes(ctx, session, args.mailboxIds);
		const permissions = await checkedPermissions(ctx, {
			scopes: args.scopes ?? scopesOf({ access: args.access ?? 'read' }),
			unattended: args.unattendedScopes ?? [],
		});
		const token = randomToken(TOKEN_RANDOM_CHARS, MCP_TOKEN_PREFIX);
		const clientId = await ctx.db.insert('mcpClients', {
			organizationId: session.activeOrganizationId,
			userId: session.userId,
			label,
			tokenHash: await hashApiKey(token),
			tokenPrefix: token.slice(0, TOKEN_PREFIX_SHOWN),
			...permissions,
			mailboxIds,
			...(args.expiresAt !== undefined ? { expiresAt: checkedExpiry(args.expiresAt) } : {}),
			activityCount: 0,
			createdAt: Date.now(),
		});
		return { clientId, token };
	},
});

/** The caller's own client, or a not-found that does not say whether the id exists. */
async function loadOwnClient(
	ctx: MutationCtx,
	clientId: Id<'mcpClients'>,
	session: MutationSessionContext
): Promise<Doc<'mcpClients'>> {
	const client = await ctx.db.get(clientId);
	if (
		!client ||
		client.userId !== session.userId ||
		client.organizationId !== session.activeOrganizationId
	) {
		throwNotFound('Client');
	}
	return client;
}

// authz: self-scope — a member changes only their own client (client.userId === session.userId).
export const update = mcpMutation({
	args: {
		clientId: v.id('mcpClients'),
		label: v.optional(v.string()),
		mailboxIds: v.optional(v.array(v.id('mailboxes'))),
		scopes: v.optional(v.array(mailAgentScopeValidator)),
		unattendedScopes: v.optional(v.array(mailAgentWriteScopeValidator)),
		// `null` removes the end date.
		expiresAt: v.optional(v.union(v.number(), v.null())),
	},
	handler: async (ctx, args, session): Promise<void> => {
		const client = await loadOwnClient(ctx, args.clientId, session);
		if (client.revokedAt !== undefined) throwInvalidState('This connection was revoked');
		const patch: Partial<Doc<'mcpClients'>> = {};
		if (args.label !== undefined) patch.label = checkedLabel(args.label);
		if (args.mailboxIds !== undefined) {
			patch.mailboxIds = await checkedMailboxes(ctx, session, args.mailboxIds);
		}
		if (args.scopes !== undefined || args.unattendedScopes !== undefined) {
			const scopes = args.scopes ?? scopesOf(client);
			const current = client.unattendedScopes ?? [];
			const unattended = args.unattendedScopes ?? current.filter((scope) => scopes.includes(scope));
			Object.assign(patch, await checkedPermissions(ctx, { scopes, unattended }, current));
		}
		if (args.expiresAt !== undefined) {
			patch.expiresAt = args.expiresAt === null ? undefined : checkedExpiry(args.expiresAt);
		}
		await ctx.db.patch(client._id, patch);
		await cancelOutOfReach(ctx, client._id);
	},
});

/**
 * Stop a client for now, or let it go on. Its token, settings and waiting
 * actions stay; the owner can still decide on those.
 */
// authz: self-scope — a member pauses only their own client (client.userId === session.userId).
export const setPaused = mcpMutation({
	args: { clientId: v.id('mcpClients'), isPaused: v.boolean() },
	handler: async (ctx, args, session): Promise<void> => {
		const client = await loadOwnClient(ctx, args.clientId, session);
		if (client.revokedAt !== undefined) throwInvalidState('This connection was revoked');
		if ((client.pausedAt !== undefined) === args.isPaused) return;
		await ctx.db.patch(client._id, { pausedAt: args.isPaused ? Date.now() : undefined });
	},
});

// authz: self-scope — pauses the caller's own clients, read by their userId.
export const pauseAll = mcpMutation({
	args: {},
	handler: async (ctx, _args, session): Promise<{ paused: number }> => {
		const rows = await ctx.db
			.query('mcpClients')
			.withIndex('by_user_and_org', (q) =>
				q.eq('userId', session.userId).eq('organizationId', session.activeOrganizationId)
			)
			.collect(); // bounded: one member's connections
		const now = Date.now();
		const running = rows.filter(
			(client) =>
				client.revokedAt === undefined &&
				client.pausedAt === undefined &&
				!isClientExpired(client, now)
		);
		for (const client of running) await ctx.db.patch(client._id, { pausedAt: now });
		return { paused: running.length };
	},
});

// authz: self-scope — a member revokes only their own client (client.userId === session.userId).
export const revoke = mcpMutation({
	args: { clientId: v.id('mcpClients') },
	handler: async (ctx, args, session) => {
		const client = await loadOwnClient(ctx, args.clientId, session);
		if (client.revokedAt !== undefined) return;
		await ctx.db.patch(client._id, { revokedAt: Date.now() });
		// What it asked for and nobody approved goes with the token.
		await cancelPendingForClient(ctx, client._id);
	},
});

/**
 * Turn a presented token into a client and spend one request from its rate
 * limit, in one transaction. A miss spends from the caller's per-IP failure
 * budget instead (the bucket the API-key verifier uses), so guessing tokens
 * is throttled. A revoked or expired client stops here; whether any other one
 * may still do anything is decided per call by `mcp/access.ts`.
 */
export const authenticate = internalMutation({
	args: { tokenHash: v.string(), ip: v.string() },
	handler: async (ctx, args) => {
		const client = await ctx.db
			.query('mcpClients')
			.withIndex('by_token_hash', (q) => q.eq('tokenHash', args.tokenHash))
			.unique();
		if (!client || client.revokedAt !== undefined) {
			const failure = await rateLimiter.limit(ctx, 'apiKeyAuthFailure', { key: args.ip });
			return failure.ok
				? ({ ok: false, reason: 'invalid' } as const)
				: ({ ok: false, reason: 'rate_limited', retryAfter: failure.retryAfter ?? 1000 } as const);
		}
		const now = Date.now();
		if (isClientExpired(client, now)) return { ok: false, reason: 'expired' } as const;
		const limit = await rateLimiter.limit(ctx, 'apiRequest', { key: client._id });
		if (!limit.ok) {
			return { ok: false, reason: 'rate_limited', retryAfter: limit.retryAfter ?? 1000 } as const;
		}
		const lastUsedAt = client.lastUsedAt ?? 0;
		if (now - lastUsedAt >= LAST_USED_GRANULARITY_MS) {
			await ctx.db.patch(client._id, { lastUsedAt: now });
			if (Math.floor(now / TRIM_INTERVAL_MS) !== Math.floor(lastUsedAt / TRIM_INTERVAL_MS)) {
				await ctx.scheduler.runAfter(0, internal.mcp.activity.trim, { clientId: client._id });
			}
		}
		// With the server switched off no call is served, so no tool is listed either.
		const isServed = await isFeatureEnabled(ctx, 'mail.mcp');
		return {
			ok: true,
			clientId: client._id,
			scopes: isServed ? scopesOf(client) : [],
		} as const;
	},
});
