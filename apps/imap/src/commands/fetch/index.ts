import { logger } from '../../logger.js';
import { parseList } from '../../parser.js';
import type { ImapCommandModule } from '../types.js';
import { asyncSession } from '../helpers/session.js';
import { resolveSelectedSet, uidRuns } from '../helpers/seqMap.js';
import { loadChangedEnvelopesUpTo, streamEnvelopes } from '../helpers/folderPaging.js';
import { holdSequence } from '../helpers/sequenceGate.js';
import { type FetchEnvelope, formatEnvelope, formatFlags, formatInternalDate } from './format.js';
import {
	type BodySectionRequest,
	bodySectionParts,
	parseBodySectionItem,
	partialsReachEnd,
} from './bodySection.js';
import { finishPartialRead, readForPartial } from './partialReads.js';
import { serverFailure } from '../helpers/replies.js';
import {
	downloadRaw,
	forEachOrdered,
	markSeenBatch,
	mintRawUrls,
	RAW_DOWNLOAD_CONCURRENCY,
	RAW_URL_BATCH,
} from './rawBodies.js';

export interface FetchArgs {
	readonly set: string;
	readonly itemsToken: string;
	readonly byUid: boolean;
	/** CONDSTORE: answer only for messages whose modseq is past this one. */
	readonly changedSince?: number;
}

/** RFC 7162 §3.1.4.1. The value is a mod-sequence, so digits only. */
const CHANGED_SINCE = /^\(\s*CHANGEDSINCE\s+(\d{1,15})\s*\)$/i;

/**
 * Changed messages held in memory at once. A client that asks from long ago
 * (or from 0) gets the page-by-page walk instead.
 */
const MAX_CHANGED_ROWS = 2_000;

/** Octet separators for splicing body literals into a FETCH response Buffer. */
const SPACE = Buffer.from(' ', 'ascii');
const CLOSE_PAREN = Buffer.from(')', 'ascii');

/**
 * FETCH and UID FETCH share this module. The UID dispatcher constructs
 * args with `byUid: true`; direct FETCH defaults to false.
 *
 * The message set is resolved against a sequence ↔ UID map (UIDs ascending;
 * position i is sequence number i+1, RFC 3501 §2.3.1): the client's sequence
 * view for a non-UID set, which holds *sequence numbers* (positions), and the
 * folder as it is for a UID set. Either way each matched row carries the
 * sequence number the client knows in the `* {seq} FETCH` reply — never a
 * fabricated 1..N counter. See `helpers/seqMap.ts#resolveSelectedSet`.
 *
 * Body retrieval (RFC 3501 §6.4.5) supports the whole message, the
 * HEADER / TEXT sections, single-part bodies, the RFC822* aliases, and
 * partial `<offset.length>` slices. A non-`.PEEK` body retrieval on a
 * read-write mailbox sets \Seen as a side effect (§7.4.2) and the FETCH
 * response carries the resulting FLAGS.
 *
 * Output is paced by the socket: after each response the module waits for
 * `deps.waitForDrain`, and the ordered download loop only starts the next
 * body once the response ahead of it has been taken. A slow reader therefore
 * holds at most the output budget plus {@link RAW_DOWNLOAD_CONCURRENCY}
 * bodies, not the whole requested mailbox. When the connection closes the
 * session is cancelled: no further Convex pages, \Seen writes, URL mints or
 * downloads are issued, in-flight downloads are aborted, and nothing more is
 * sent.
 */
export const fetchModule: ImapCommandModule<FetchArgs> = {
	verbs: ['FETCH'],
	requires: 'selected',
	// A FETCH that implicitly sets \Seen writes flags, so it runs alone.
	concurrent: ({ itemsToken }) =>
		parseList(itemsToken).every((item) => parseBodySectionItem(item.toUpperCase())?.peek ?? true),
	parseArgs(rawArgs) {
		const [set, itemsToken, modifier] = rawArgs;
		if (!set || !itemsToken) {
			return { ok: false, error: 'FETCH requires <set> (items)' };
		}
		if (!modifier?.toUpperCase().includes('CHANGEDSINCE')) {
			return { ok: true, args: { set, itemsToken, byUid: false } };
		}
		const since = CHANGED_SINCE.exec(modifier)?.[1];
		if (since === undefined) {
			return { ok: false, error: 'FETCH requires (CHANGEDSINCE <mod-sequence>)' };
		}
		return { ok: true, args: { set, itemsToken, byUid: false, changedSince: Number(since) } };
	},
	start({ deps, state, args, tag, send }) {
		const rawItems = parseList(args.itemsToken).map((s) => s.toUpperCase());
		const items = new Set(rawItems);
		// RFC 7162 §3.1.4.1: CHANGEDSINCE implies the MODSEQ item.
		const { changedSince } = args;
		if (changedSince !== undefined) items.add('MODSEQ');
		// Body sections in request order; non-body items handled via the set.
		const bodyRequests: BodySectionRequest[] = [];
		for (const item of rawItems) {
			const req = parseBodySectionItem(item);
			if (req) bodyRequests.push(req);
		}
		const needsRaw = bodyRequests.length > 0;
		// A non-PEEK body retrieval implicitly sets \Seen on a read-write
		// mailbox (§7.4.2). EXAMINE / read-only selects never mutate flags.
		const setsSeen = !state.selected!.readOnly && bodyRequests.some((b) => !b.peek);

		const label = args.byUid ? 'UID FETCH' : 'FETCH';

		return asyncSession(async (signal) => {
			// A sequence set answers in the numbering it was given, so nothing may
			// renumber the client's messages until it completes; a UID set may
			// first announce changes, then streams beside other FETCHes.
			const lease = holdSequence(deps, args.byUid ? 'sync' : 'shared');
			/**
			 * Pace output: when the socket is over its budget, a promise that
			 * settles once it has taken what was sent (rejecting if the
			 * connection went meanwhile); otherwise nothing to wait for.
			 */
			const paced = (): Promise<void> | undefined => {
				const wait = deps.waitForDrain?.();
				return wait?.then(() => signal.throwIfAborted());
			};
			try {
				await lease.ready;
				// Resolve the set: a non-UID set holds positions in the client's
				// sequence view, a UID set holds UIDs (and first brings the view up
				// to date). Either way `resolved` is ordered by the sequence number
				// the client knows and carries the UID to fetch.
				const named = await resolveSelectedSet(
					deps,
					state,
					args.set,
					args.byUid,
					send,
					lease,
					signal
				);
				lease.downgrade();

				// CHANGEDSINCE asks the modseq index which messages changed, so a
				// client that resyncs pays for the changes, not for the folder. Past
				// the cap `changed` is null and the walk below filters instead.
				const changed =
					changedSince === undefined || named.resolved.length === 0
						? null
						: await loadChangedEnvelopesUpTo(
								deps.convex,
								state.selected!.folderId,
								changedSince,
								MAX_CHANGED_ROWS,
								signal
							);
				const changedUids = changed && new Set(changed.map((m) => m.uid));
				const resolved = changedUids
					? named.resolved.filter(({ uid }) => changedUids.has(uid))
					: named.resolved;

				if (resolved.length === 0) {
					send(`${tag} OK ${label} completed`);
					return;
				}

				const emit = (
					{ seq, m }: { seq: number; m: FetchEnvelope },
					seenFlags: string | undefined,
					raw: Buffer | null
				): Promise<void> | undefined => {
					const fields: string[] = [];
					if (args.byUid || items.has('UID')) fields.push(`UID ${m.uid}`);
					if (items.has('FLAGS') || setsSeen) {
						fields.push(`FLAGS (${seenFlags ?? formatFlagsWithSeen(m, setsSeen)})`);
					}
					if (items.has('INTERNALDATE')) {
						fields.push(`INTERNALDATE "${formatInternalDate(m.internalDate)}"`);
					}
					if (items.has('RFC822.SIZE')) fields.push(`RFC822.SIZE ${m.rawSize}`);
					if (items.has('ENVELOPE')) fields.push(`ENVELOPE ${formatEnvelope(m)}`);
					if (items.has('MODSEQ')) fields.push(`MODSEQ (${m.modseq})`);

					// Body sections carry raw 8-bit/binary octets, so the whole
					// `* seq FETCH (...)` line is assembled as a Buffer: the
					// ASCII prose fields, then each body literal spliced in
					// verbatim. Sending it as a UTF-8 string would re-encode the
					// body and desync the declared `{N}` octet count.
					if (raw != null) {
						// The prose prefix keeps the UTF-8 text path (an ENVELOPE
						// subject/name may carry non-ASCII); only the appended
						// body literal is spliced in as verbatim raw octets. The
						// section octets are views into `raw`, so the one concat
						// below is the only copy of the body; the pump writes it
						// and the CRLF without copying again.
						const parts: Buffer[] = [
							Buffer.from(
								`* ${seq} FETCH (${fields.length > 0 ? `${fields.join(' ')} ` : ''}`,
								'utf8'
							),
						];
						for (const [i, req] of bodyRequests.entries()) {
							if (i > 0) parts.push(SPACE);
							parts.push(...bodySectionParts(req, raw));
						}
						parts.push(CLOSE_PAREN);
						send(Buffer.concat(parts));
					} else {
						send(`* ${seq} FETCH (${fields.join(' ')})`);
					}
					return paced();
				};

				type Row = { seq: number; m: FetchEnvelope };
				// One message read in chunks: its bytes are kept between the
				// commands (see partialReads.ts), so only the first downloads it.
				const sendPartial = async (row: Row): Promise<void> => {
					signal.throwIfAborted();
					const { _id: id, flagSeen } = row.m;
					const [seen, raw] = await Promise.all([
						markSeenBatch(deps.convex, setsSeen && !flagSeen ? [id] : []),
						readForPartial(id, async () =>
							downloadRaw((await mintRawUrls(deps.convex, [id])).get(id), signal)
						),
					]);
					signal.throwIfAborted();
					if (raw !== null && partialsReachEnd(bodyRequests, raw)) finishPartialRead(id);
					await emit(row, seen.get(id), raw);
				};
				const isPartialRead = resolved.length === 1 && bodyRequests.some((b) => b.partial);

				// Per chunk: one \Seen write and one URL mint, side by side,
				// then the downloads in parallel and the responses in order.
				// The implicit \Seen still lands before the chunk's FLAGS are
				// emitted, so each response reflects the new flag set.
				const sendChunk = async (chunk: Row[]): Promise<void> => {
					if (isPartialRead) return sendPartial(chunk[0]!);
					// A cancelled FETCH marks nothing \Seen and mints nothing
					// past the chunk it was on.
					signal.throwIfAborted();
					const ids = chunk.map(({ m }) => m._id);
					const [seen, urls] = await Promise.all([
						setsSeen
							? markSeenBatch(
									deps.convex,
									chunk.filter(({ m }) => !m.flagSeen).map(({ m }) => m._id)
								)
							: Promise.resolve(new Map<string, string>()),
						mintRawUrls(deps.convex, ids),
					]);
					await forEachOrdered(
						chunk,
						RAW_DOWNLOAD_CONCURRENCY,
						({ m }) => downloadRaw(urls.get(m._id), signal),
						(row, raw) => emit(row, seen.get(row.m._id), raw),
						signal
					);
				};

				// Envelopes for exactly the requested messages: one UID range
				// per run of consecutive sequence numbers, so a sparse set reads
				// the rows it names rather than its min..max span. Pages are
				// matched against `resolved` (both ascending by UID) and sent as
				// they arrive — the first response does not wait for the last
				// page, and the sidecar holds one page and one chunk, not the set.
				let next = 0;
				let dropped = 0;
				let chunk: Row[] = [];
				const pages = changed
					? [changed]
					: streamEnvelopes(
							deps.convex,
							state.selected!.folderId,
							uidRuns(resolved),
							resolved.length,
							signal
						);
				for await (const page of pages) {
					for (const m of page) {
						// The UID list and the envelope pages are separate reads, so
						// a concurrent EXPUNGE can retire a message between them.
						// Dropping it is right (it no longer exists), but silently
						// dropping it is how a paging bug would look too — it is
						// counted and logged below.
						while (next < resolved.length && resolved[next]!.uid < m.uid) {
							dropped += 1;
							next += 1;
						}
						const target = resolved[next];
						if (target === undefined || target.uid !== m.uid) continue;
						next += 1;
						if (changedSince !== undefined && m.modseq <= changedSince) continue;
						const row: Row = { seq: target.seq, m };
						if (!needsRaw) {
							signal.throwIfAborted();
							const wait = emit(row, undefined, null);
							if (wait) await wait;
						} else {
							chunk.push(row);
							if (chunk.length === RAW_URL_BATCH) {
								await sendChunk(chunk);
								chunk = [];
							}
						}
					}
				}
				if (chunk.length > 0) await sendChunk(chunk);
				dropped += resolved.length - next;

				if (dropped > 0) {
					logger.warn({ dropped, label }, 'FETCH: resolved UIDs missing from envelope pages');
				}
				send(`${tag} OK ${label} completed`);
			} catch (err) {
				// The connection is gone: nobody is left to answer.
				if (signal.aborted) return;
				logger.error({ err }, 'FETCH failed');
				send(serverFailure(tag, label));
			} finally {
				lease.release();
			}
		});
	},
};

/**
 * Render the message's flags as they will be after an implicit \Seen.
 * Used when the \Seen write did not report the row (it was already seen,
 * or it vanished) but the response must still carry FLAGS.
 */
function formatFlagsWithSeen(m: FetchEnvelope, setsSeen: boolean): string {
	const base = formatFlags(m);
	if (!setsSeen || m.flagSeen) return base;
	return base.length > 0 ? `\\Seen ${base}` : '\\Seen';
}
