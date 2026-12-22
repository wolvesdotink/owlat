/**
 * The sidecar half of the "never read a whole folder" contract.
 *
 * The Convex reads behind FETCH now answer with one page plus a resume point,
 * so the command modules have to stitch pages back together — and the stitching
 * must not disturb what the wire sees. A `FETCH 1:*` over a folder several
 * pages deep still has to emit every message exactly once, in ascending
 * sequence order, with the TRUE sequence number (RFC 3501 §2.3.1.2), while
 * every individual Convex read stays inside a bounded window.
 *
 * The IDLE poll is checked here too: it must ask `fetchChangedEnvelopes`
 * (`by_folder_and_modseq`) what changed, never a UID window it then filters.
 */

import { describe, expect, it, vi } from 'vitest';
import { getFunctionName } from 'convex/server';
import { fetchModule, type FetchArgs } from '../index.js';
import { idleModule } from '../../idle/index.js';
import { loadChangedEnvelopes } from '../../helpers/folderPaging.js';
import type { FetchEnvelope } from '../format.js';
import type { CommandDeps, ConnectionState, ImapVerb, StartArgs } from '../../types.js';

// convex/server declares AnyFunctionReference without exporting it.
type AnyFunctionReference = Parameters<typeof getFunctionName>[0];

vi.mock('../../../logger.js', () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** Page size the fake backend serves — small, so a 7-UID folder is 3 pages. */
const PAGE = 3;

function envelope(uid: number): FetchEnvelope {
	return {
		_id: `m-${uid}`,
		uid,
		modseq: uid,
		rawSize: 10,
		rfc822MessageId: `mid-${uid}@example.com`,
		fromAddress: 'jane@example.com',
		toAddresses: ['bob@example.com'],
		ccAddresses: [],
		bccAddresses: [],
		subject: `s${uid}`,
		internalDate: Date.UTC(2026, 5, 9, 10, 30, 5),
		flagSeen: true,
		flagFlagged: false,
		flagAnswered: false,
		flagDraft: false,
		flagDeleted: false,
		customFlags: [],
	};
}

interface QueryCall {
	readonly ref: string;
	readonly params: Record<string, unknown>;
}

/**
 * A Convex stub that pages exactly like the backend: `limit` rows at a time,
 * `nextUid` set only when the page came back full.
 */
function makePagingConvex(uids: readonly number[], calls: QueryCall[]) {
	const rows = uids.map(envelope);
	return {
		query: vi.fn(async (fnRef: AnyFunctionReference, params: Record<string, unknown>) => {
			const ref = getFunctionName(fnRef);
			calls.push({ ref, params });
			if (ref.endsWith(':folderMembershipPage')) return null;
			if (ref.endsWith(':listFolderUidsPage')) {
				const after = (params['afterUid'] as number | undefined) ?? 0;
				const page = uids.filter((u) => u >= after).slice(0, PAGE);
				return {
					uids: page,
					nextUid: page.length < PAGE ? null : (page[page.length - 1] ?? 0) + 1,
				};
			}
			if (ref.endsWith(':fetchEnvelopes')) {
				const low = params['uidLow'] as number;
				const high = params['uidHigh'] as number;
				const page = rows.filter((r) => r.uid >= low && r.uid <= high).slice(0, PAGE);
				return {
					rows: page,
					nextUid: page.length < PAGE ? null : (page[page.length - 1]?.uid ?? 0) + 1,
				};
			}
			return null;
		}),
		mutation: vi.fn(),
		action: vi.fn(),
	};
}

function selectedState(total: number): ConnectionState {
	return {
		auth: { mailboxId: 'mb1', appPasswordId: 'ap1', address: 'a@test', userId: 'u1' },
		selected: {
			folderId: 'f1',
			folderName: 'INBOX',
			uidValidity: 1,
			uidNext: total + 1,
			highestModseq: total,
			totalCount: total,
			readOnly: false,
		},
		clientId: null,
	};
}

describe('FETCH over a folder deeper than one page', () => {
	it('FETCH 1:* emits every message once, in true sequence order', async () => {
		const uids = [2, 4, 6, 8, 10, 12, 14];
		const calls: QueryCall[] = [];
		const convex = makePagingConvex(uids, calls);
		const lines: string[] = [];
		const args: FetchArgs = { set: '1:*', itemsToken: '(UID)', byUid: false };
		const session = fetchModule.start({
			deps: { convex } as unknown as CommandDeps,
			state: selectedState(uids.length),
			args,
			tag: 'a001',
			verb: 'FETCH' as ImapVerb,
			send: (line: string) => lines.push(line as string),
		} as StartArgs<FetchArgs>);
		await session.completion;

		expect(lines.filter((l) => l.startsWith('* '))).toEqual([
			'* 1 FETCH (UID 2)',
			'* 2 FETCH (UID 4)',
			'* 3 FETCH (UID 6)',
			'* 4 FETCH (UID 8)',
			'* 5 FETCH (UID 10)',
			'* 6 FETCH (UID 12)',
			'* 7 FETCH (UID 14)',
		]);
		expect(lines.pop()).toBe('a001 OK FETCH completed');

		// The UID list took three pages, each resuming past the previous one —
		// no single read asked for the folder.
		const uidPages = calls.filter((c) => c.ref.endsWith(':listFolderUidsPage'));
		expect(uidPages.map((c) => c.params['afterUid'])).toEqual([undefined, 7, 13]);
		// Envelope reads stay inside the requested 2..14 window.
		const envelopePages = calls.filter((c) => c.ref.endsWith(':fetchEnvelopes'));
		expect(envelopePages.length).toBeGreaterThan(1);
		for (const call of envelopePages) {
			expect(call.params['uidHigh']).toBe(14);
			expect(call.params['uidLow'] as number).toBeGreaterThanOrEqual(2);
		}
	});

	it('a UID FETCH of one message reads only that UID window', async () => {
		const uids = [2, 4, 6, 8, 10, 12, 14];
		const calls: QueryCall[] = [];
		const convex = makePagingConvex(uids, calls);
		const lines: string[] = [];
		const args: FetchArgs = { set: '10', itemsToken: '(UID)', byUid: true };
		const session = fetchModule.start({
			deps: { convex } as unknown as CommandDeps,
			state: selectedState(uids.length),
			args,
			tag: 'a002',
			verb: 'FETCH' as ImapVerb,
			send: (line: string) => lines.push(line as string),
		} as StartArgs<FetchArgs>);
		await session.completion;

		expect(lines.filter((l) => l.startsWith('* '))).toEqual(['* 5 FETCH (UID 10)']);
		const envelopePages = calls.filter((c) => c.ref.endsWith(':fetchEnvelopes'));
		expect(envelopePages).toHaveLength(1);
		expect(envelopePages[0]!.params).toMatchObject({ uidLow: 10, uidHigh: 10 });
	});
});

describe('a walk that never terminates fails the command', () => {
	it('FETCH answers NO [UNAVAILABLE] rather than a prefix of the mailbox under a tagged OK', async () => {
		// A backend that always reports "there is more" (a contract change, a
		// folder growing faster than it is read). Truncating here would tell the
		// client its mailbox ends where the guard fired.
		const convex = {
			query: vi.fn(async (fnRef: AnyFunctionReference, params: Record<string, unknown>) => {
				const ref = getFunctionName(fnRef);
				if (ref.endsWith(':folderMembershipPage')) return null;
				if (ref.endsWith(':listFolderUidsPage')) {
					const after = (params['afterUid'] as number | undefined) ?? 1;
					return { uids: [after, after + 1, after + 2], nextUid: after + 3 };
				}
				return null;
			}),
			mutation: vi.fn(),
			action: vi.fn(),
		};
		const lines: string[] = [];
		const args: FetchArgs = { set: '1:*', itemsToken: '(UID)', byUid: false };
		const session = fetchModule.start({
			deps: { convex } as unknown as CommandDeps,
			state: selectedState(3),
			args,
			tag: 'a004',
			verb: 'FETCH' as ImapVerb,
			send: (line: string) => lines.push(line as string),
		} as StartArgs<FetchArgs>);
		await session.completion;

		expect(lines).toEqual(['a004 NO [UNAVAILABLE] FETCH failed']);
	});

	it('a resume point that does not advance fails immediately, not after 500 round trips', async () => {
		const convex = {
			query: vi.fn(async (fnRef: AnyFunctionReference) => {
				const ref = getFunctionName(fnRef);
				if (ref.endsWith(':folderMembershipPage')) return null;
				if (ref.endsWith(':listFolderUidsPage')) return { uids: [1, 2, 3], nextUid: 1 };
				return null;
			}),
			mutation: vi.fn(),
			action: vi.fn(),
		};
		const lines: string[] = [];
		const args: FetchArgs = { set: '1:*', itemsToken: '(UID)', byUid: false };
		const session = fetchModule.start({
			deps: { convex } as unknown as CommandDeps,
			state: selectedState(3),
			args,
			tag: 'a005',
			verb: 'FETCH' as ImapVerb,
			send: (line: string) => lines.push(line as string),
		} as StartArgs<FetchArgs>);
		await session.completion;

		expect(lines).toEqual(['a005 NO [UNAVAILABLE] FETCH failed']);
		// The membership read (not maintained), then two listing reads: the first
		// page, then the one whose resume point repeated it.
		expect(convex.query).toHaveBeenCalledTimes(3);
	});
});

describe('CHANGEDSINCE reads go through the modseq index', () => {
	it('loadChangedEnvelopes follows the pagination cursor to the end', async () => {
		const pages = [
			{ page: [envelope(1), envelope(2)], isDone: false, continueCursor: 'c1' },
			{ page: [envelope(3)], isDone: true, continueCursor: null },
		];
		const seen: Array<Record<string, unknown>> = [];
		const convex = {
			query: vi.fn(async (fnRef: AnyFunctionReference, params: Record<string, unknown>) => {
				const ref = getFunctionName(fnRef);
				expect(ref).toMatch(/:fetchChangedEnvelopes$/);
				seen.push(params);
				return pages[seen.length - 1];
			}),
		};

		const rows = await loadChangedEnvelopes(convex as never, 'f1', 7, undefined, 2);

		expect(rows.map((r) => r.uid)).toEqual([1, 2, 3]);
		expect(seen).toHaveLength(2);
		expect(seen[0]).toMatchObject({ modseqSince: 7 });
		expect(seen[1]!['paginationOpts']).toMatchObject({ cursor: 'c1' });
	});

	it('loadChangedEnvelopes reads no further page once its signal aborts', async () => {
		const controller = new AbortController();
		const convex = {
			query: vi.fn(async () => {
				controller.abort(new Error('session ended'));
				return { page: [envelope(1)], isDone: false, continueCursor: 'c1' };
			}),
		};

		await expect(loadChangedEnvelopes(convex as never, 'f1', 7, controller.signal)).rejects.toThrow(
			'session ended'
		);
		expect(convex.query).toHaveBeenCalledTimes(1);
	});

	it('hands the changed rows back in UID order, not the index\u2019s write order', async () => {
		const convex = {
			query: vi.fn(async () => ({
				// `by_folder_and_modseq` yields write order; UID 9 was flagged last.
				page: [envelope(4), envelope(9), envelope(1)],
				isDone: true,
				continueCursor: null,
			})),
		};

		const rows = await loadChangedEnvelopes(convex as never, 'f1', 0);

		expect(rows.map((r) => r.uid)).toEqual([1, 4, 9]);
	});

	it('the IDLE poll asks what changed, never a UID window it filters afterwards', async () => {
		vi.useFakeTimers();
		try {
			const refs: string[] = [];
			const convex = {
				query: vi.fn(async (fnRef: AnyFunctionReference) => {
					const ref = getFunctionName(fnRef);
					refs.push(ref);
					if (ref.endsWith(':peekFolderModseq')) {
						return { highestModseq: 9, uidNext: 4, totalCount: 3, unseenCount: 1 };
					}
					if (ref.endsWith(':folderMembershipPage')) return null;
					if (ref.endsWith(':listFolderUidsPage')) return { uids: [1, 2, 3], nextUid: null };
					if (ref.endsWith(':fetchChangedEnvelopes')) {
						return { page: [envelope(1)], isDone: true, continueCursor: null };
					}
					return null;
				}),
				mutation: vi.fn(),
				action: vi.fn(),
			};
			const lines: string[] = [];
			const session = idleModule.start({
				deps: {
					convex,
					config: { idleTimeoutMs: 60_000 },
					commit: () => {},
				} as unknown as CommandDeps,
				state: selectedState(2),
				args: undefined,
				tag: 'a003',
				verb: 'IDLE' as ImapVerb,
				send: (line: string) => lines.push(line as string),
			} as StartArgs<void>);

			await vi.advanceTimersByTimeAsync(5_000);
			session.cancel();
			await session.completion;

			expect(refs).toContain('mail/imap/fetch:fetchChangedEnvelopes');
			expect(refs).not.toContain('mail/imap/fetch:fetchEnvelopes');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('FETCH (CHANGEDSINCE n)', () => {
	const UIDS = Array.from({ length: 12 }, (_, i) => (i + 1) * 2);

	/** {@link makePagingConvex} that also serves the modseq index; `modseq` is the uid. */
	function makeChangedConvex(calls: QueryCall[], changed: readonly number[], isEndless = false) {
		const convex = makePagingConvex(UIDS, calls);
		const { query } = convex;
		return {
			...convex,
			query: vi.fn(async (fnRef: AnyFunctionReference, params: Record<string, unknown>) => {
				const ref = getFunctionName(fnRef);
				if (!ref.endsWith(':fetchChangedEnvelopes')) return query(fnRef, params);
				calls.push({ ref, params });
				const page = isEndless
					? Array.from({ length: 1_001 }, (_, i) => envelope(i + 1))
					: changed.map(envelope);
				return { page, isDone: !isEndless, continueCursor: isEndless ? 'next' : null };
			}),
		};
	}

	async function run(rawArgs: string[], convex: unknown, module: typeof fetchModule = fetchModule) {
		const parsed = module.parseArgs(rawArgs);
		if (!parsed.ok) return [parsed.error];
		const lines: string[] = [];
		const session = module.start({
			deps: { convex } as unknown as CommandDeps,
			state: selectedState(UIDS.length),
			args: parsed.args,
			tag: 'a006',
			verb: 'FETCH' as ImapVerb,
			send: (line: string) => lines.push(line as string),
		} as StartArgs<FetchArgs>);
		await session.completion;
		return lines;
	}

	it('answers with the changed messages in the set, reading no other envelope', async () => {
		const calls: QueryCall[] = [];
		// UID 24 changed too, but the client did not ask about it.
		const convex = makeChangedConvex(calls, [20, 24, 18]);

		const lines = await run(['1:10', '(UID FLAGS)', '(CHANGEDSINCE 17)'], convex);

		expect(lines).toEqual([
			'* 9 FETCH (UID 18 FLAGS (\\Seen) MODSEQ (18))',
			'* 10 FETCH (UID 20 FLAGS (\\Seen) MODSEQ (20))',
			'a006 OK FETCH completed',
		]);
		const changedReads = calls.filter((c) => c.ref.endsWith(':fetchChangedEnvelopes'));
		expect(changedReads.map((c) => c.params['modseqSince'])).toEqual([17]);
		expect(calls.some((c) => c.ref.endsWith(':fetchEnvelopes'))).toBe(false);
	});

	it('sends nothing but the tagged OK when nothing changed', async () => {
		const convex = makeChangedConvex([], []);
		expect(await run(['1:*', '(FLAGS)', '(CHANGEDSINCE 99)'], convex)).toEqual([
			'a006 OK FETCH completed',
		]);
	});

	it('walks the folder and filters when too much changed to hold in memory', async () => {
		const calls: QueryCall[] = [];
		const lines = await run(
			['1:*', '(UID)', '(CHANGEDSINCE 20)'],
			makeChangedConvex(calls, [], true)
		);

		expect(lines).toEqual([
			'* 11 FETCH (UID 22 MODSEQ (22))',
			'* 12 FETCH (UID 24 MODSEQ (24))',
			'a006 OK FETCH completed',
		]);
		expect(calls.filter((c) => c.ref.endsWith(':fetchChangedEnvelopes'))).toHaveLength(2);
	});

	it.each(['(CHANGEDSINCE)', '(CHANGEDSINCE x)', '(CHANGEDSINCE 1 VANISHED)'])(
		'refuses %s',
		(modifier) => {
			expect(fetchModule.parseArgs(['1:*', '(UID)', modifier]).ok).toBe(false);
		}
	);
});
