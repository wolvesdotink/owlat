/**
 * Saved block (public surface) — thin shells that delegate row writes
 * to the **Saved block (module)** at `emailBlocks/module.ts`, plus the
 * read queries (`list`, `get`, `getStatsByTeam`) unchanged from the
 * former `emailBlocks.ts`.
 *
 * The legacy `incrementUsage` mutation is gone — zero callers, and the
 * canonical writer of `emailBlocks.usageCount` is now the lifecycle's
 * `update_block_usage_counts` effect routed through the module.
 */

import { v, type ObjectType } from 'convex/values';
import { authedMutation, authedQuery } from '../lib/authedFunctions';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { throwNotFound } from '../_utils/errors';
import { isRecord } from '@owlat/shared/utils/guards';

// Userless audit attribution — saved-block mutations historically have
// no session check (mirrors the pre-deepening behavior). Audit logs
// still fire so the surface is observable.
const SYSTEM_USER_ID = 'system:email_block_api';

// ─── Content parsing for `blockCount` denormalization in reads ──────────────

/**
 * How many Blocks a saved block's content holds: the length of a
 * `{ blocks: [...] }` envelope, 1 for a single `{ type, content }` block, and 0
 * for anything else, unparseable JSON included.
 */
function getBlockCount(contentJson: string): number {
	let parsed: unknown;
	try {
		parsed = JSON.parse(contentJson);
	} catch {
		return 0;
	}
	if (!isRecord(parsed)) return 0;
	if (Array.isArray(parsed['blocks'])) return parsed['blocks'].length;
	return 'type' in parsed && 'content' in parsed ? 1 : 0;
}

// ─── Read queries (unchanged) ───────────────────────────────────────────────

// all-members: the saved-block library every role inserts into emails;
// writing it needs templates:manage.
export const get = authedQuery({
	args: { blockId: v.id('emailBlocks') },
	handler: async (ctx, args) => {
		const block = await ctx.db.get(args.blockId);
		if (!block) return null;
		return {
			...block,
			blockCount: getBlockCount(block.content),
		};
	},
});

// all-members: the block count on the send overview.
export const getStatsByTeam = authedQuery({
	args: {},
	handler: async (ctx) => {
		const blocks = await ctx.db.query('emailBlocks').collect();
		// bounded: emailBlocks is intrinsically small (one row per saved block)
		return {
			total: blocks.length,
		};
	},
});

const listArgs = {
	search: v.optional(v.string()),
	sortBy: v.optional(v.union(v.literal('recent'), v.literal('mostUsed'), v.literal('name'))),
};

/** The saved blocks matching a search, in the asked-for order, with their block count. */
async function readBlocks(ctx: QueryCtx, args: ObjectType<typeof listArgs>) {
	let blocks = await ctx.db.query('emailBlocks').collect();
	// bounded: emailBlocks is intrinsically small (one row per saved block)

	if (args.search) {
		const search = args.search.toLowerCase().trim();
		blocks = blocks.filter((b) => {
			const name = b.name.toLowerCase();
			const description = (b.description || '').toLowerCase();
			return name.includes(search) || description.includes(search);
		});
	}

	const sortBy = args.sortBy || 'recent';
	switch (sortBy) {
		case 'mostUsed':
			blocks.sort((a, b) => b.usageCount - a.usageCount);
			break;
		case 'name':
			blocks.sort((a, b) => a.name.localeCompare(b.name));
			break;
		case 'recent':
		default:
			blocks.sort((a, b) => b.updatedAt - a.updatedAt);
			break;
	}

	return blocks.map((block) => ({
		...block,
		blockCount: getBlockCount(block.content),
	}));
}

// all-members: the saved-block library every role inserts into emails;
// writing it needs templates:manage.
export const list = authedQuery({
	args: listArgs,
	handler: async (ctx, args) => await readBlocks(ctx, args),
});

/**
 * The library page's cards. They show a block's name and numbers, never its
 * design, so `content` stays behind; the editor's picker, which inserts the
 * design, reads `list`.
 */
// all-members: the same rows as `list`, with less on each.
export const listCards = authedQuery({
	args: listArgs,
	handler: async (ctx, args) =>
		(await readBlocks(ctx, args)).map(({ content: _content, ...card }) => card),
});

// ─── Write mutations — thin shells that delegate to the module ──────────────

/**
 * Create a saved block via the module. Replaces the old
 * direct insert that bypassed the audit log.
 */
export const create = authedMutation({
	args: {
		name: v.string(),
		description: v.optional(v.string()),
		content: v.string(),
	},
	handler: async (ctx, args, session): Promise<Id<'emailBlocks'>> => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can create saved blocks'
		);
		const outcome = await ctx.runMutation(internal.emailBlocks.module.create, {
			name: args.name,
			description: args.description,
			content: args.content,
			userId: SYSTEM_USER_ID,
		});
		return outcome.blockId;
	},
});

/**
 * Update name / description / content. Delegates to the module — the
 * module classifies the change kind and emits the right propagation
 * effects (content → propagate_content + schedule_rerender;
 * name → propagate_name; description-only → audit_log).
 */
export const update = authedMutation({
	args: {
		blockId: v.id('emailBlocks'),
		name: v.optional(v.string()),
		// Omitted leaves the description as it is; an empty string removes it.
		description: v.optional(v.string()),
		content: v.optional(v.string()),
	},
	handler: async (ctx, args, session): Promise<Id<'emailBlocks'>> => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can update saved blocks'
		);
		const outcome = await ctx.runMutation(internal.emailBlocks.module.update, {
			blockId: args.blockId,
			patch: {
				name: args.name,
				description: args.description,
				content: args.content,
			},
			userId: SYSTEM_USER_ID,
		});
		if (!outcome.ok) {
			throwNotFound('Email block');
		}
		return args.blockId;
	},
});

/**
 * Duplicate a saved block. Delegates to the module so the clone fires
 * the `email_block.duplicated` audit log.
 */
export const duplicate = authedMutation({
	args: { blockId: v.id('emailBlocks') },
	handler: async (ctx, args, session): Promise<Id<'emailBlocks'>> => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can duplicate saved blocks'
		);
		const outcome = await ctx.runMutation(internal.emailBlocks.module.duplicate, {
			blockId: args.blockId,
			userId: SYSTEM_USER_ID,
		});
		if (!outcome.ok) {
			throwNotFound('Email block');
		}
		return outcome.blockId;
	},
});

/**
 * Delete a saved block. Delegates to the module; the module detaches
 * the block from every consumer row (strips `savedBlockRef` + the
 * `linkedBlockIds` entry) before the row is deleted.
 */
export const remove = authedMutation({
	args: { blockId: v.id('emailBlocks') },
	handler: async (ctx, args, session): Promise<void> => {
		requirePermission(
			hasPermission(session.role, 'templates:manage'),
			'Only owners and admins can delete saved blocks'
		);
		const outcome = await ctx.runMutation(internal.emailBlocks.module.remove, {
			blockId: args.blockId,
			userId: SYSTEM_USER_ID,
		});
		if (!outcome.ok) {
			throwNotFound('Email block');
		}
	},
});
