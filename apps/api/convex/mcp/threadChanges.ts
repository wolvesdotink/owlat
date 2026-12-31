/**
 * What the MCP thread tools do to a batch of conversations.
 *
 * One call changes at most {@link MESSAGES_PER_CALL_MAX} messages, so it fits a
 * transaction and its undo record fits a row. A conversation it did not finish
 * is named in `remaining` instead of being cut off silently.
 *
 * Every write goes through the helper the Postbox mutation of the same verb
 * uses, so counters, IMAP state and a connected provider stay in step. What a
 * client does is no evidence about the member: none of it feeds the triage
 * tallies or the arrival rules that learn from what a person files.
 *
 * Not a Convex function module. The caller has checked that the client may
 * change this mailbox.
 */

import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import { throwInvalidState, throwNotFound } from '../_utils/errors';
import { isMessageSnoozed } from '../lib/mailSnooze';
import type { FolderRole } from '../lib/validators/mail';
import type { McpChange, McpThreadAction } from '../lib/validators/mcp';
import { recordRemoteChanges, type RemoteChange } from '../mail/external/remoteOps';
import { isAllowedHookTarget } from '../mail/filterValidation';
import { FolderFlagWrites, writeMessageFlags } from '../mail/flagWrites';
import {
	recordArchivedMoves,
	recordMailLabelled,
	recordMailMuted,
	recordMailSnoozed,
} from '../mail/interpret/threadEvents';
import { applyLabelToMessage, reconcileThreadLabel } from '../mail/labelsMembership';
import { moveMessagesToFolder } from '../mail/messageActions';
import { markThreadMuted, unmuteThread } from '../mail/mute';
import { setThreadsPinned } from '../mail/pins';
import { snoozeMessages, wakeMessages } from '../mail/snooze';
import { applyThreadFlagDeltas, type ThreadFlagDeltas } from '../mail/threadAggregates';

export const MESSAGES_PER_CALL_MAX = 100;
/** Messages one call reads while it looks for the ones to change. */
const SCAN_PER_CALL_MAX = 2000;

/** What was sent and what is still being written belongs to no triage. */
const NEVER_MOVED: ReadonlySet<FolderRole> = new Set(['sent', 'drafts']);
/** Mail already sorted out: moving it back takes restore_threads or not_spam. */
const SORTED_OUT: ReadonlySet<FolderRole> = new Set(['trash', 'spam']);

export interface ThreadChangeResult {
	changes: McpChange[];
	changedThreadIds: Id<'mailThreads'>[];
	/** Conversations with more to change than this call took on. */
	remainingThreadIds: Id<'mailThreads'>[];
}

type Message = Doc<'mailMessages'>;
type Keep = (message: Message, role: FolderRole | undefined) => boolean;

/** Collects the messages one call changes, within its two budgets. */
class Selection {
	readonly messages: Message[] = [];
	readonly unfinished = new Set<Id<'mailThreads'>>();
	private scansLeft = SCAN_PER_CALL_MAX;

	constructor(
		private readonly folders: ReadonlyMap<Id<'mailFolders'>, Doc<'mailFolders'>>,
		private readonly ceiling: number
	) {}

	async take(
		threadId: Id<'mailThreads'>,
		rows: AsyncIterable<Message>,
		keep: Keep = () => true,
		most = Number.POSITIVE_INFINITY
	): Promise<void> {
		let taken = 0;
		for await (const message of rows) {
			if (this.scansLeft === 0) {
				this.unfinished.add(threadId);
				return;
			}
			this.scansLeft -= 1;
			const folder = this.folders.get(message.folderId);
			if (!folder || message._creationTime > this.ceiling) continue;
			if (!keep(message, folder.role)) continue;
			if (this.messages.length === MESSAGES_PER_CALL_MAX) {
				this.unfinished.add(threadId);
				return;
			}
			this.messages.push(message);
			taken += 1;
			if (taken === most) return;
		}
	}
}

type Run = {
	ctx: MutationCtx;
	mailboxId: Id<'mailboxes'>;
	userId: string;
	threads: Doc<'mailThreads'>[];
	folders: ReadonlyMap<Id<'mailFolders'>, Doc<'mailFolders'>>;
	selection: Selection;
	now: number;
};

function folderOfRole(run: Run, role: FolderRole): Doc<'mailFolders'> {
	for (const folder of run.folders.values()) if (folder.role === role) return folder;
	throwInvalidState(`This mailbox has no ${role} folder.`);
}

/** Every message of the threads, newest first. */
async function selectAnywhere(run: Run, keep: Keep): Promise<void> {
	for (const thread of run.threads) {
		const rows = run.ctx.db
			.query('mailMessages')
			.withIndex('by_thread_and_received', (q) => q.eq('threadId', thread._id))
			.order('desc');
		await run.selection.take(thread._id, rows, keep);
	}
}

/** The threads' messages in the folders with `role`, found through the index. */
async function selectInRole(run: Run, role: FolderRole, keep?: Keep): Promise<void> {
	for (const thread of run.threads) {
		for (const folder of run.folders.values()) {
			if (folder.role !== role) continue;
			const rows = run.ctx.db
				.query('mailMessages')
				.withIndex('by_thread_folder_received', (q) =>
					q.eq('threadId', thread._id).eq('folderId', folder._id)
				)
				.order('desc');
			await run.selection.take(thread._id, rows, keep);
		}
	}
}

/** Move the selection, with the change each message's undo needs. */
async function moveSelected(
	run: Run,
	target: Doc<'mailFolders'>,
	options: { isNeedsReplyKept?: boolean } = {}
): Promise<McpChange[]> {
	const { messages } = run.selection;
	if (messages.length === 0) return [];
	const { moved } = await moveMessagesToFolder(
		run.ctx,
		{ messageIds: messages.map((message) => message._id), targetFolderId: target._id },
		{ ...options, isFolderRolesOnly: true }
	);
	return moved.map((entry) => ({
		kind: 'folder',
		messageId: entry.messageId,
		before: entry.sourceFolderId,
		after: target._id,
	}));
}

const isTriaged: Keep = (_message, role) =>
	role === undefined || !(NEVER_MOVED.has(role) || SORTED_OUT.has(role));

async function moveAction(run: Run, action: McpThreadAction): Promise<McpChange[]> {
	switch (action.tool) {
		case 'archive_threads': {
			const target = folderOfRole(run, 'archive');
			await selectInRole(run, 'inbox', (message) => !isMessageSnoozed(message, run.now));
			// A client filing a conversation does not decide that it needs no answer.
			const changes = await moveSelected(run, target, { isNeedsReplyKept: true });
			await recordArchivedMoves(
				run.ctx,
				run.selection.messages.map((message) => ({ messageId: message._id })),
				run.userId
			);
			return changes;
		}
		case 'unarchive_threads':
			await selectInRole(run, 'archive');
			return moveSelected(run, folderOfRole(run, 'inbox'));
		case 'restore_threads':
			await selectInRole(run, 'trash');
			return moveSelected(run, folderOfRole(run, 'inbox'));
		case 'move_threads': {
			const target = action.folderId && run.folders.get(action.folderId);
			if (!target) throwNotFound('Folder');
			if (!isAllowedHookTarget(target)) {
				throwInvalidState('Conversations cannot be moved into this folder.');
			}
			await selectAnywhere(
				run,
				(message, role) => message.folderId !== target._id && isTriaged(message, role)
			);
			return moveSelected(run, target, { isNeedsReplyKept: true });
		}
		case 'trash_threads':
			await selectAnywhere(run, isTriaged);
			return moveSelected(run, folderOfRole(run, 'trash'));
		case 'report_spam': {
			await selectAnywhere(run, isTriaged);
			await stampVerdict(run, 'spam');
			return moveSelected(run, folderOfRole(run, 'spam'));
		}
		case 'not_spam': {
			await selectInRole(run, 'spam');
			await stampVerdict(run, 'ham');
			return moveSelected(run, folderOfRole(run, 'inbox'));
		}
		default:
			return [];
	}
}

async function stampVerdict(run: Run, verdict: 'spam' | 'ham'): Promise<void> {
	for (const message of run.selection.messages) {
		await run.ctx.db.patch(message._id, { spamVerdict: verdict, updatedAt: run.now });
	}
}

/** The flag a tool sets: read by index for the ones that clear it everywhere. */
async function flagAction(
	run: Run,
	flag: 'seen' | 'flagged',
	value: boolean
): Promise<McpChange[]> {
	const { ctx, selection } = run;
	const field = flag === 'seen' ? 'flagSeen' : 'flagFlagged';
	for (const thread of run.threads) {
		if (flag === 'seen' && value) {
			const unread = ctx.db
				.query('mailMessages')
				.withIndex('by_thread_and_seen', (q) => q.eq('threadId', thread._id).eq('flagSeen', false));
			await selection.take(thread._id, unread);
		} else if (flag === 'flagged' && !value) {
			const starred = ctx.db
				.query('mailMessages')
				.withIndex('by_thread_and_flagged', (q) =>
					q.eq('threadId', thread._id).eq('flagFlagged', true)
				);
			await selection.take(thread._id, starred);
		} else {
			// Unread and starred go on the newest received message, as the list row
			// does it: the whole conversation unread would hide where to go on.
			const newest = ctx.db
				.query('mailMessages')
				.withIndex('by_thread_and_received', (q) => q.eq('threadId', thread._id))
				.order('desc');
			await selection.take(
				thread._id,
				newest,
				(_message, role) => role === undefined || !NEVER_MOVED.has(role),
				1
			);
		}
	}
	return writeFlags(
		ctx,
		selection.messages.filter((message) => message[field] !== value),
		flag,
		value
	);
}

/** Write one flag on messages that do not have it yet, with every counter it moves. */
export async function writeFlags(
	ctx: MutationCtx,
	messages: readonly Message[],
	flag: 'seen' | 'flagged',
	value: boolean
): Promise<McpChange[]> {
	const folders = new FolderFlagWrites(ctx);
	const threads: ThreadFlagDeltas = new Map();
	const remote: RemoteChange[] = [];
	const changes: McpChange[] = [];
	for (const message of messages) {
		const change = await writeMessageFlags(ctx, folders, threads, message, { [flag]: value });
		if (!change) continue;
		remote.push(change);
		changes.push({ kind: flag, messageId: message._id, after: value });
	}
	await folders.flush();
	await applyThreadFlagDeltas(ctx, threads);
	await recordRemoteChanges(ctx, remote);
	return changes;
}

/** Add or remove one label on messages, then settle their threads. */
export async function writeLabel(
	ctx: MutationCtx,
	messages: readonly Message[],
	labelId: Id<'mailLabels'>,
	isAdded: boolean,
	now: number
): Promise<McpChange[]> {
	const changes: McpChange[] = [];
	const threadIds = new Set<Id<'mailThreads'>>();
	for (const message of messages) {
		if (!(await applyLabelToMessage(ctx, message, labelId, isAdded, now))) continue;
		changes.push({ kind: 'label', messageId: message._id, labelId, after: isAdded });
		threadIds.add(message.threadId);
	}
	for (const threadId of threadIds) await reconcileThreadLabel(ctx, threadId, labelId, now);
	return changes;
}

async function labelAction(run: Run, action: McpThreadAction): Promise<McpChange[]> {
	const { ctx, userId, now } = run;
	const label = action.labelId && (await ctx.db.get(action.labelId));
	if (!label || label.mailboxId !== run.mailboxId) throwNotFound('Label');
	const isAdded = action.isOn !== false;
	await selectAnywhere(run, (message) => message.labelIds.includes(label._id) !== isAdded);
	const changes = await writeLabel(ctx, run.selection.messages, label._id, isAdded, now);
	for (const threadId of new Set(run.selection.messages.map((message) => message.threadId))) {
		await recordMailLabelled(ctx, threadId, { userId, labelId: label._id, isAdded, at: now });
	}
	return changes;
}

async function snoozeAction(run: Run, until: number | null): Promise<McpChange[]> {
	const { ctx, selection, now } = run;
	if (until === null) {
		await selectAnywhere(run, (message) => message.snoozedUntil != null);
		await wakeMessages(ctx, selection.messages, now);
	} else {
		if (until <= now) throwInvalidState('The time to snooze until has passed.');
		await selectInRole(run, 'inbox', (message) => message.snoozedUntil !== until);
		await snoozeMessages(ctx, selection.messages, until, now);
		await recordMailSnoozed(
			ctx,
			selection.messages.map((message) => message.threadId),
			{ userId: run.userId, until }
		);
	}
	return selection.messages.map((message) => ({
		kind: 'snooze',
		messageId: message._id,
		before: message.snoozedUntil ?? null,
		after: until,
	}));
}

async function muteAction(run: Run, isMuted: boolean): Promise<McpChange[]> {
	const { ctx, userId, now } = run;
	const changes: McpChange[] = [];
	if (isMuted) {
		await selectInRole(run, 'inbox');
		changes.push(...(await moveSelected(run, folderOfRole(run, 'archive'))));
	}
	for (const thread of run.threads) {
		if ((thread.mutedAt !== undefined) === isMuted) continue;
		// Muting files the whole inbox pile, so it waits until this call has.
		if (run.selection.unfinished.has(thread._id)) continue;
		if (isMuted) await markThreadMuted(ctx, thread);
		else await unmuteThread(ctx, thread);
		await recordMailMuted(ctx, thread._id, { userId, isMuted, at: now });
		changes.push({ kind: 'mute', threadId: thread._id, after: isMuted });
	}
	return changes;
}

async function applyTool(run: Run, action: McpThreadAction): Promise<McpChange[]> {
	const isOn = action.isOn !== false;
	switch (action.tool) {
		case 'mark_threads':
			return flagAction(run, 'seen', isOn);
		case 'star_threads':
			return flagAction(run, 'flagged', isOn);
		case 'label_threads':
			return labelAction(run, action);
		case 'snooze_threads':
			return snoozeAction(run, action.until ?? 0);
		case 'unsnooze_threads':
			return snoozeAction(run, null);
		case 'pin_threads': {
			const { changed } = await setThreadsPinned(run.ctx, run.mailboxId, run.threads, isOn);
			return changed.map((threadId) => ({ kind: 'pin', threadId, after: isOn }));
		}
		case 'mute_threads':
			return muteAction(run, isOn);
		default:
			return moveAction(run, action);
	}
}

/** Run one thread tool on its conversations; one that is gone by now is skipped. */
export async function applyThreadChange(
	ctx: MutationCtx,
	args: {
		mailboxId: Id<'mailboxes'>;
		userId: string;
		action: McpThreadAction;
		/** The newest creation time to touch: mail that came in after the decision stays as it is. */
		ceiling?: number;
	}
): Promise<ThreadChangeResult> {
	const threads: Doc<'mailThreads'>[] = [];
	for (const threadId of args.action.threadIds) {
		const thread = await ctx.db.get(threadId);
		if (thread && thread.mailboxId === args.mailboxId) threads.push(thread);
	}
	if (threads.length === 0) throwNotFound('Conversation');
	const rows = await ctx.db
		.query('mailFolders')
		.withIndex('by_mailbox', (q) => q.eq('mailboxId', args.mailboxId))
		.collect(); // bounded: one mailbox's folders
	const folders = new Map(rows.map((folder) => [folder._id, folder]));
	const selection = new Selection(folders, args.ceiling ?? Number.POSITIVE_INFINITY);
	const { mailboxId, userId } = args;
	const run: Run = { ctx, mailboxId, userId, threads, folders, selection, now: Date.now() };
	const changes = await applyTool(run, args.action);
	const remainingThreadIds = [...selection.unfinished];
	if (changes.length === 0 && remainingThreadIds.length > 0) {
		throwInvalidState('This conversation is too long for this tool. Do it in Owlat.');
	}
	const threadOf = new Map(selection.messages.map((message) => [message._id, message.threadId]));
	const changed = new Set<Id<'mailThreads'>>();
	for (const change of changes) {
		const threadId = 'threadId' in change ? change.threadId : threadOf.get(change.messageId);
		if (threadId) changed.add(threadId);
	}
	return { changes, changedThreadIds: [...changed], remainingThreadIds };
}
