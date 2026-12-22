/**
 * IMAP STORE — flag writes (see mail/imap/ for the module overview).
 *
 * Every mutation here bumps the folder's `highestModseq` so CONDSTORE/QRESYNC
 * clients can resync incrementally; UID / modseq allocation stays behind these
 * functions so the IMAP server never needs to know the storage shape. The
 * conversation's `unreadCount` / `hasFlagged` move with the messages, as they
 * do for the app's own flag writes (`flagWrites.ts`).
 *
 * The flag vocabulary lives here too: `isImapSystemFlag` is the one place that
 * decides what counts as a system flag, and APPEND reads it from here rather
 * than repeating the test.
 */

import { storeFlags as storeFlagsContract } from '@owlat/worker-protocol/imap';
import { internalMutation } from '../../lib/writeFence';
import type { Id, Doc } from '../../_generated/dataModel';
import { isMessageSnoozed } from '../../lib/mailSnooze';
import { FolderFlagWrites } from '../flagWrites';
import { recordMessageCounters } from '../messageCounters';
import {
	applyThreadFlagDeltas,
	recordThreadFlagChange,
	type ThreadFlagDeltas,
} from '../threadAggregates';
import { changedRemoteFlags, recordRemoteChanges, type RemoteChange } from '../external/remoteOps';

const IMAP_FLAG_TO_FIELD: Record<string, keyof Doc<'mailMessages'>> = {
	'\\seen': 'flagSeen',
	'\\flagged': 'flagFlagged',
	'\\answered': 'flagAnswered',
	'\\draft': 'flagDraft',
	'\\deleted': 'flagDeleted',
};

export function isImapSystemFlag(flag: string): boolean {
	return flag.startsWith('\\');
}

interface FlagDelta {
	systemFlags: Partial<
		Record<'flagSeen' | 'flagFlagged' | 'flagAnswered' | 'flagDraft' | 'flagDeleted', boolean>
	>;
	customFlagsAdd: string[];
	customFlagsRemove: string[];
}

function buildFlagDelta(rawFlags: string[], mode: 'set' | 'add' | 'remove'): FlagDelta {
	const delta: FlagDelta = {
		systemFlags: {},
		customFlagsAdd: [],
		customFlagsRemove: [],
	};
	for (const f of rawFlags) {
		const lower = f.toLowerCase();
		if (isImapSystemFlag(lower)) {
			const field = IMAP_FLAG_TO_FIELD[lower];
			if (!field) continue;
			delta.systemFlags[field as keyof FlagDelta['systemFlags']] = mode !== 'remove';
		} else {
			if (mode === 'remove') delta.customFlagsRemove.push(f);
			else delta.customFlagsAdd.push(f);
		}
	}
	return delta;
}

/**
 * STORE / UID STORE — apply a flag change to one or more messages.
 *
 * `mode` mirrors IMAP semantics: `set` overrides ALL flags with the
 * provided list, `add` (`+FLAGS`) ORs them in, `remove` (`-FLAGS`) clears.
 */
export const storeFlags = internalMutation({
	args: storeFlagsContract.args,
	returns: storeFlagsContract.returns,
	handler: async (ctx, args) => {
		const updated: Array<{
			messageId: Id<'mailMessages'>;
			uid: number;
			modseq: number;
			flags: string[];
		}> = [];
		const unchanged: Array<{ messageId: Id<'mailMessages'>; uid: number }> = [];

		const folders = new FolderFlagWrites(ctx);
		const threads: ThreadFlagDeltas = new Map();

		const delta = buildFlagDelta(args.flags, args.mode);
		const remote: RemoteChange[] = [];

		for (const id of args.messageIds) {
			const message = await ctx.db.get(id);
			if (!message) continue;

			// CONDSTORE: skip messages that have changed since the requested
			// baseline. The IMAP server reports them in the MODIFIED response.
			if (args.unchangedSinceModseq !== undefined && message.modseq > args.unchangedSinceModseq) {
				unchanged.push({ messageId: message._id, uid: message.uid });
				continue;
			}

			const patch: Partial<Doc<'mailMessages'>> = { updatedAt: Date.now() };

			if (args.mode === 'set') {
				patch.flagSeen = !!delta.systemFlags.flagSeen;
				patch.flagFlagged = !!delta.systemFlags.flagFlagged;
				patch.flagAnswered = !!delta.systemFlags.flagAnswered;
				patch.flagDraft = !!delta.systemFlags.flagDraft;
				patch.flagDeleted = !!delta.systemFlags.flagDeleted;
				patch.customFlags = delta.customFlagsAdd;
			} else {
				if (delta.systemFlags.flagSeen !== undefined) patch.flagSeen = delta.systemFlags.flagSeen;
				if (delta.systemFlags.flagFlagged !== undefined)
					patch.flagFlagged = delta.systemFlags.flagFlagged;
				if (delta.systemFlags.flagAnswered !== undefined)
					patch.flagAnswered = delta.systemFlags.flagAnswered;
				if (delta.systemFlags.flagDraft !== undefined)
					patch.flagDraft = delta.systemFlags.flagDraft;
				if (delta.systemFlags.flagDeleted !== undefined)
					patch.flagDeleted = delta.systemFlags.flagDeleted;
				if (delta.customFlagsAdd.length > 0 || delta.customFlagsRemove.length > 0) {
					const next = new Set(message.customFlags);
					for (const f of delta.customFlagsAdd) next.add(f);
					for (const f of delta.customFlagsRemove) next.delete(f);
					patch.customFlags = Array.from(next);
				}
			}

			// Each message gets its own modseq; the folder is written once, below.
			const folderModseqValue = await folders.nextModseq(message.folderId);
			if (folderModseqValue === null) throw new Error('Folder not found');
			patch.modseq = folderModseqValue;

			await ctx.db.patch(id, patch);
			await recordMessageCounters(ctx, message, { ...message, ...patch });
			remote.push({
				kind: 'flags',
				message,
				flags: changedRemoteFlags(message, {
					seen: patch.flagSeen,
					flagged: patch.flagFlagged,
					answered: patch.flagAnswered,
				}),
			});

			const newSeen = patch.flagSeen ?? message.flagSeen;
			// The folder count leaves snoozed messages out, so theirs must not move it.
			if (newSeen !== message.flagSeen && !isMessageSnoozed(message, Date.now())) {
				folders.adjustUnseen(message.folderId, newSeen ? -1 : 1);
			}
			recordThreadFlagChange(threads, message.threadId, message, {
				flagSeen: newSeen,
				flagFlagged: patch.flagFlagged ?? message.flagFlagged,
			});

			const finalCustom = patch.customFlags ?? message.customFlags;
			const flagsOut: string[] = [];
			if (patch.flagSeen ?? message.flagSeen) flagsOut.push('\\Seen');
			if (patch.flagFlagged ?? message.flagFlagged) flagsOut.push('\\Flagged');
			if (patch.flagAnswered ?? message.flagAnswered) flagsOut.push('\\Answered');
			if (patch.flagDraft ?? message.flagDraft) flagsOut.push('\\Draft');
			if (patch.flagDeleted ?? message.flagDeleted) flagsOut.push('\\Deleted');
			for (const f of finalCustom) flagsOut.push(f);

			updated.push({
				messageId: message._id,
				uid: message.uid,
				modseq: folderModseqValue,
				flags: flagsOut,
			});
		}

		await folders.flush();
		await applyThreadFlagDeltas(ctx, threads);
		await recordRemoteChanges(ctx, remote);
		return { updated, unchanged };
	},
});
