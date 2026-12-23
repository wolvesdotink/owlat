/**
 * Historical backfill — the migration counterpart to forward sync.
 *
 * Forward sync (forwardSync.ts) only ever pulls NEW mail: it records
 * each folder's high-water UID and fetches `lastSeenUid+1:*` going forward. A
 * migration ("Migrate from Google") needs the OLD mail too, so this walks each
 * folder's UID space DOWN from the high-water mark to UID 1 in descending
 * batches, ingesting every message through the same `ingestMessage` path.
 *
 * The Convex side (mail/migration.ts) owns the per-folder cursor on
 * `externalMailFolderSync.backfillCursor`, so a worker restart resumes
 * mid-folder, and the split between messages that landed and messages that did
 * not (`messagesImported` / `messagesFailed`). This module is dependency-injected (no ImapFlow / Convex imports)
 * so the descending-walk logic is unit-testable; `backfillRunner.ts` wires the real
 * IMAP fetch + Convex mutations in.
 */

import type { FolderRole } from './folders.js';
import { runIngestPipeline } from './ingestPipeline.js';

export interface BackfillRange {
	/** Lowest UID in this batch (inclusive). */
	start: number;
	/** Highest UID in this batch (inclusive). */
	end: number;
}

/**
 * The next descending UID range to fetch, or null once the folder is fully
 * walked. `cursor` is the highest UID NOT yet backfilled; after fetching the
 * returned `[start, end]` the caller drops the cursor to `start - 1`.
 */
export function nextBackfillRange(cursor: number, batchSize: number): BackfillRange | null {
	if (cursor <= 0) return null;
	const size = Math.max(1, Math.floor(batchSize));
	const end = cursor;
	const start = Math.max(1, cursor - size + 1);
	return { start, end };
}

/**
 * The next range when the folder's UIDs are known (`remaining`, ascending, all
 * at or below `cursor`): the `batchSize` newest messages left, however far apart
 * their UIDs are. Takes them off `remaining`. The last range reaches down to
 * UID 1, so the persisted cursor says the folder is done.
 */
function nextListedRange(remaining: number[], cursor: number, batchSize: number): BackfillRange {
	const batch = remaining.splice(-Math.max(1, Math.floor(batchSize)));
	return { start: remaining.length > 0 ? (batch[0] ?? 1) : 1, end: cursor };
}

export interface BackfillFetchedMessage {
	uid: number;
	/** Raw RFC822 bytes, or null if the server returned no source. */
	source: Buffer | null;
	flags: Set<string>;
	/**
	 * The mailbox already holds this message — recognised from its Message-ID
	 * BEFORE the body was downloaded, so `source` is deliberately null and there
	 * is nothing to ingest. It still counts as present: ingesting it would have
	 * ended in the same `duplicate` the ingest path already treats as landed.
	 */
	alreadyPresent?: boolean;
}

export interface BackfillFolderTarget {
	remoteName: string;
	role: FolderRole | undefined;
	/** Folder high-water UID (uidNext - 1) — the descending cursor's ceiling. */
	ceilingUid: number;
	/** Actual message count (mailbox.exists) — the progress denominator; IMAP
	 * UIDs are sparse so the UID ceiling overstates the count. */
	messageCount: number;
}

/** A backfill message whose raw bytes are uploaded, waiting for its ingest call. */
export interface StagedBackfillMessage {
	/** Make the ingest call; resolves with whether the message landed. */
	commit(): Promise<boolean>;
	/** Free the upload of a message whose ingest call will never be made. */
	discard(): Promise<void>;
}

export interface BackfillFolderDeps {
	batchSize: number;
	/** Snapshot the ceiling/count and return the UID to start descending from,
	 * or null if there's no active migration / sync row (then skip the folder). */
	initFolder(
		remoteName: string,
		ceilingUid: number,
		messageCount: number
	): Promise<{ startCursor: number } | null>;
	/** The UIDs the folder holds at or below `cursor`, or null when the server
	 * would not say. With them the walk goes from message to message; without, it
	 * steps through the whole UID space, most of which is empty in a folder that
	 * mail has been moved out of for years. */
	listUids?(remoteName: string, cursor: number): Promise<number[] | null>;
	/** Fetch one UID range (inclusive) — collected fully, with no IMAP lock held
	 * during the per-message ingest that follows. Sparse UIDs ⇒ fewer than
	 * `end-start+1` results. Messages the mailbox already holds may come back
	 * flagged `alreadyPresent` with no body, so a re-walk does not re-download
	 * mail that is already imported. */
	fetchBatch(remoteName: string, start: number, end: number): Promise<BackfillFetchedMessage[]>;
	/** Ingest one message (reuses the forward-sync `ingestMessage` path). Resolves
	 * false when the server stored NOTHING and the message is not already in the
	 * mailbox either — a skip the caller must not read as an import. */
	ingest(
		remoteName: string,
		role: FolderRole | undefined,
		uid: number,
		raw: Buffer,
		flags: Set<string>
	): Promise<boolean>;
	/** Report one message this walk could not store, so the failure is visible
	 * somewhere. The backfill swallowing ingest errors in silence is how an
	 * ingest that threw on EVERY message still finished as "100% imported". */
	reportIngestFailure(remoteName: string, uid: number, error: unknown): void;
	/** The upload half of `ingest`, run ahead of time: resolves with the ingest
	 * call still to make, and a way to free the upload if that call is never
	 * made (the walk stopped first). When given, a batch uploads
	 * `ingestConcurrency` messages at once and commits them one at a time in
	 * fetch order, instead of paying both round trips per message in series. */
	stageIngest?(
		remoteName: string,
		role: FolderRole | undefined,
		uid: number,
		raw: Buffer,
		flags: Set<string>
	): Promise<StagedBackfillMessage>;
	/** Uploads in flight at once when `stageIngest` is given (default 1). */
	ingestConcurrency?: number;
	/** Persist batch progress: cursor dropped to `newCursor`, with the batch split
	 * into messages that landed and messages that did not. Returns false once the
	 * migration is no longer importing (e.g. the user hit Cancel), so the walk
	 * stops at this batch boundary instead of finishing a possibly-huge folder
	 * first. */
	recordProgress(
		remoteName: string,
		newCursor: number,
		importedDelta: number,
		failedDelta: number
	): Promise<boolean>;
	/** Cooperative cancellation (worker stop). */
	isStopped(): boolean;
	/** Runs between two batches of the same folder, once the first one's
	 * progress is persisted. The connection forward-polls the INBOX here: the walk
	 * keeps another folder selected, so INBOX IDLE is off for as long as the
	 * folder takes, and new mail would otherwise wait for the periodic poll.
	 * Not called after the folder's last batch — the next folder's own INBOX poll
	 * covers that gap. */
	betweenBatches?(): Promise<void>;
}

/**
 * Walk one folder's history from its high-water UID down to 1 in descending
 * batches. Persists a cursor after every batch (crash-safe resume) and advances
 * the cursor past the WHOLE range even if a single message fails to ingest, so
 * one bad message never head-of-line-blocks the rest. Returns true when the
 * folder is fully walked (cursor reached 0), false if it was interrupted or has
 * no active migration.
 */
export async function backfillFolder(
	deps: BackfillFolderDeps,
	target: BackfillFolderTarget
): Promise<boolean> {
	const init = await deps.initFolder(target.remoteName, target.ceilingUid, target.messageCount);
	if (!init) return false; // no active migration / sync row — nothing to do

	let cursor = init.startCursor;
	const remaining = await remainingUids(deps, target, cursor);
	while (!deps.isStopped()) {
		if (cursor <= 0) return true; // walked to UID 1 — folder done
		const range = remaining
			? nextListedRange(remaining, cursor, deps.batchSize)
			: nextBackfillRange(cursor, deps.batchSize);
		if (!range) return true;

		const messages = await deps.fetchBatch(target.remoteName, range.start, range.end);
		let imported = 0;
		let failed = 0;
		await runIngestPipeline(
			// A server quirk can return a UID outside the requested range — don't
			// count it against this folder's `messageCount` denominator.
			messages.filter((msg) => msg.uid >= range.start && msg.uid <= range.end),
			{
				concurrency: deps.stageIngest ? (deps.ingestConcurrency ?? 1) : 1,
				stage: (msg) => stageOne(deps, target, msg),
				commit: async (msg, staged) => {
					if (msg.alreadyPresent) {
						// Skipped before the download, so the provider's bandwidth was never
						// spent on it. Counted exactly as the ingest path counts the
						// `duplicate` it would otherwise have returned, so a resumed or
						// re-walked import reports the same numbers it always did.
						imported++;
						return;
					}
					if (!msg.source) {
						// The server listed the message but returned no body. Nothing was
						// stored, so it is not an import — but it did consume one of the
						// folder's messages, so it counts toward progress like a failure.
						failed++;
						return;
					}
					try {
						if (!staged.ok) throw staged.error;
						const landed = staged.value ? await staged.value.commit() : false;
						// A server-side skip stores nothing and does NOT throw, so counting
						// every non-throwing ingest as an import would reopen exactly the
						// hole this split closes.
						if (landed) imported++;
						else failed++;
					} catch (error) {
						// Skip one bad message (e.g. oversized); the cursor still advances
						// past the whole range below. The message stays on the remote
						// server. It is NOT counted as imported: a run where every ingest
						// threw has to end up looking like the total failure it is, not
						// like a completed import of the same size.
						deps.reportIngestFailure(target.remoteName, msg.uid, error);
						failed++;
					}
				},
				isStopped: () => deps.isStopped(),
				discard: async (_msg, staged) => {
					await staged?.discard();
				},
			}
		);

		const newCursor = range.start - 1;
		// Progress advances on `imported + failed`, so the walk still reaches the
		// folder's `messageCount` denominator and the bar still completes; the two
		// numbers stay apart on the migration row so the count of mail that
		// actually landed is the truth.
		const stillImporting = await deps.recordProgress(
			target.remoteName,
			newCursor,
			imported,
			failed
		);
		cursor = newCursor;
		if (!stillImporting) return false; // migration cancelled — stop promptly
		if (cursor > 0 && !deps.isStopped()) await deps.betweenBatches?.();
	}
	return false; // interrupted
}

/**
 * The UIDs still to walk, ascending, or null to step through the UID space
 * instead: when one batch covers it anyway, when the server gives no list, and
 * when the list names fewer messages than the folder reported, since a message
 * the list left out would never be imported.
 */
async function remainingUids(
	deps: BackfillFolderDeps,
	target: BackfillFolderTarget,
	cursor: number
): Promise<number[] | null> {
	if (!deps.listUids || cursor <= deps.batchSize) return null;
	const listed = await deps.listUids(target.remoteName, cursor);
	if (!listed) return null;
	if (cursor >= target.ceilingUid && listed.length < target.messageCount) return null;
	return listed.filter((uid) => uid >= 1 && uid <= cursor).sort((a, b) => a - b);
}

/**
 * The staged half of one message's ingest: the call still to make, or null
 * when there is nothing to ingest (already present, or no body). Without a
 * `stageIngest` dep the whole ingest is deferred to the commit, which keeps the
 * old one-message-at-a-time behaviour.
 */
async function stageOne(
	deps: BackfillFolderDeps,
	target: BackfillFolderTarget,
	msg: BackfillFetchedMessage
): Promise<StagedBackfillMessage | null> {
	const source = msg.source;
	if (msg.alreadyPresent || !source) return null;
	if (deps.stageIngest) {
		return await deps.stageIngest(target.remoteName, target.role, msg.uid, source, msg.flags);
	}
	return {
		commit: () => deps.ingest(target.remoteName, target.role, msg.uid, source, msg.flags),
		discard: async () => undefined, // nothing was uploaded yet
	};
}
