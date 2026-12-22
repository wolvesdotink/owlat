/**
 * Reading one message in `BODY[]<offset.length>` chunks downloads it once, not
 * once per chunk, and the message is not kept past the read.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFunctionName } from 'convex/server';
import { fetchModule, type FetchArgs } from '../index.js';
import type { FetchEnvelope } from '../format.js';
import type { CommandDeps, ConnectionState, StartArgs } from '../../types.js';
import {
	finishPartialRead,
	forgetPartialReads,
	heldPartialReadBytes,
	MAX_PARTIAL_READ_BYTES,
	PARTIAL_READ_TTL_MS,
	readForPartial,
} from '../partialReads.js';

// convex/server declares AnyFunctionReference without exporting it.
type AnyFunctionReference = Parameters<typeof getFunctionName>[0];

const CHUNK = 64 * 1024;

function harness(raw: Buffer) {
	const work = { mints: 0, downloads: 0, bytes: 0, seenWrites: 0 };
	const row: FetchEnvelope = {
		_id: 'm-1',
		uid: 1,
		modseq: 1,
		rawSize: raw.length,
		rfc822MessageId: 'mid-1@owlat.test',
		fromAddress: 'jane@owlat.test',
		toAddresses: ['bob@owlat.test'],
		ccAddresses: [],
		bccAddresses: [],
		subject: 'Hi',
		internalDate: Date.UTC(2026, 5, 9),
		flagSeen: false,
		flagFlagged: false,
		flagAnswered: false,
		flagDraft: false,
		flagDeleted: false,
		customFlags: [],
	};
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => {
			work.downloads += 1;
			work.bytes += raw.length;
			return { ok: true, arrayBuffer: async () => new Uint8Array(raw).buffer };
		})
	);
	const convex = {
		query: vi.fn(async (fnRef: AnyFunctionReference) => {
			const ref = getFunctionName(fnRef);
			if (ref.endsWith(':listFolderUidsPage')) return { uids: [1], nextUid: null };
			if (ref.endsWith(':fetchEnvelopes')) return { rows: [{ ...row }], nextUid: null };
			return null;
		}),
		action: vi.fn(async () => {
			work.mints += 1;
			return [{ messageId: row._id, url: 'https://storage.test/raw' }];
		}),
		mutation: vi.fn(async () => {
			work.seenWrites += 1;
			row.flagSeen = true;
			return {
				updated: [{ messageId: row._id, uid: 1, modseq: 2, flags: ['\\Seen'] }],
				unchanged: [],
			};
		}),
	};
	const state: ConnectionState = {
		auth: { mailboxId: 'mb1', appPasswordId: 'ap1', address: 'a@test', userId: 'u1' },
		selected: {
			folderId: 'f1',
			folderName: 'INBOX',
			uidValidity: 1,
			uidNext: 2,
			highestModseq: 1,
			totalCount: 1,
			readOnly: false,
		},
		clientId: null,
	};
	const run = async (itemsToken: string): Promise<Buffer> => {
		const sent: Buffer[] = [];
		const startArgs: StartArgs<FetchArgs> = {
			deps: { convex } as unknown as CommandDeps,
			state,
			args: { set: '1', itemsToken, byUid: true },
			tag: 'a1',
			verb: 'FETCH',
			send: (line) => sent.push(typeof line === 'string' ? Buffer.from(line, 'utf8') : line),
		};
		await fetchModule.start(startArgs).completion;
		return sent.find((line) => line.includes('BODY[')) ?? Buffer.alloc(0);
	};
	return { work, run };
}

/** The octets of the one literal in a FETCH response. */
function literal(response: Buffer): Buffer {
	const text = response.toString('latin1');
	const open = /\{(\d+)\}\r\n/.exec(text);
	if (!open) throw new Error(`no literal in ${text.slice(0, 80)}`);
	const start = open.index + open[0].length;
	return response.subarray(start, start + Number(open[1]));
}

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
	forgetPartialReads();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('reading a message in chunks', () => {
	const body = Buffer.alloc(8 * 1024 * 1024 - 100, 'Owlat \u00e9 body\r\n', 'utf8');
	const raw = Buffer.concat([Buffer.from('Subject: big\r\n\r\n'), body]);

	it('downloads the message once however many chunks it takes', async () => {
		const h = harness(raw);
		const parts: Buffer[] = [];
		for (let offset = 0; offset < raw.length; offset += CHUNK) {
			parts.push(literal(await h.run(`(UID BODY[]<${offset}.${CHUNK}>)`)));
		}
		expect(parts).toHaveLength(128);
		expect(Buffer.concat(parts).equals(raw)).toBe(true);
		expect(h.work).toEqual({ mints: 1, downloads: 1, bytes: raw.length, seenWrites: 1 });
		// The last chunk was served, so nothing is held any more.
		expect(heldPartialReadBytes()).toBe(0);
	});

	it('shares one download between chunks requested at the same time', async () => {
		const h = harness(raw);
		const parts = await Promise.all(
			[0, 1, 2, 3].map((n) => h.run(`(UID BODY.PEEK[]<${n * CHUNK}.${CHUNK}>)`))
		);
		expect(Buffer.concat(parts.map(literal)).equals(raw.subarray(0, 4 * CHUNK))).toBe(true);
		expect(h.work.downloads).toBe(1);
	});

	it('keeps nothing after a message that fits in its first chunk', async () => {
		const h = harness(Buffer.from('Subject: s\r\n\r\nsmall'));
		await h.run(`(BODY.PEEK[]<0.${CHUNK}>)`);
		expect(heldPartialReadBytes()).toBe(0);
	});

	it('forgets an abandoned read after the idle time, counted from the last chunk', async () => {
		const h = harness(raw);
		await h.run(`(BODY.PEEK[TEXT]<0.${CHUNK}>)`);
		await vi.advanceTimersByTimeAsync(PARTIAL_READ_TTL_MS - 1);
		await h.run(`(BODY.PEEK[TEXT]<${CHUNK}.${CHUNK}>)`);
		await vi.advanceTimersByTimeAsync(PARTIAL_READ_TTL_MS - 1);
		expect(heldPartialReadBytes()).toBe(raw.length);
		await vi.advanceTimersByTimeAsync(1);
		expect(heldPartialReadBytes()).toBe(0);
		expect(h.work.downloads).toBe(1);
	});

	it('still downloads a whole-message FETCH without holding it', async () => {
		const h = harness(raw);
		await h.run('(BODY.PEEK[])');
		expect(heldPartialReadBytes()).toBe(0);
	});
});

describe('readForPartial', () => {
	/** A buffer that reports `length` without allocating it. */
	const sized = (length: number): Buffer => {
		const buffer = Buffer.alloc(1);
		Object.defineProperty(buffer, 'length', { value: length });
		return buffer;
	};

	it('evicts the least recently read message to stay within the budget', async () => {
		const half = MAX_PARTIAL_READ_BYTES / 2;
		const load = vi.fn(async () => sized(half));
		await readForPartial('a', load);
		await readForPartial('b', load);
		await readForPartial('a', load);
		await readForPartial('c', load);
		expect(heldPartialReadBytes()).toBe(MAX_PARTIAL_READ_BYTES);
		expect(load).toHaveBeenCalledTimes(3);
		await readForPartial('a', load);
		expect(load).toHaveBeenCalledTimes(3);
		await readForPartial('b', load);
		expect(load).toHaveBeenCalledTimes(4);
	});

	it('never holds a message larger than the budget', async () => {
		await readForPartial('huge', async () => sized(MAX_PARTIAL_READ_BYTES + 1));
		expect(heldPartialReadBytes()).toBe(0);
	});

	it('does not keep a failed download, and a waiting chunk retries it itself', async () => {
		const first = Promise.withResolvers<Buffer | null>();
		const cancelled = readForPartial('m', () => first.promise);
		const own = vi.fn(async () => Buffer.from('ok'));
		const waiting = readForPartial('m', own);
		first.resolve(null);
		expect(await cancelled).toBeNull();
		expect(await waiting).toEqual(Buffer.from('ok'));
		expect(own).toHaveBeenCalledTimes(1);
		expect(heldPartialReadBytes()).toBe(0);
	});

	it('keeps a message whose download took longer than the idle time', async () => {
		const slow = Promise.withResolvers<Buffer | null>();
		const reading = readForPartial('m', () => slow.promise);
		await vi.advanceTimersByTimeAsync(PARTIAL_READ_TTL_MS * 2);
		slow.resolve(Buffer.from('slow'));
		await reading;
		const again = vi.fn(async () => null);
		expect(await readForPartial('m', again)).toEqual(Buffer.from('slow'));
		expect(again).not.toHaveBeenCalled();
	});

	it('does not count a download that finished after its read did', async () => {
		const slow = Promise.withResolvers<Buffer | null>();
		const reading = readForPartial('m', () => slow.promise);
		finishPartialRead('m');
		slow.resolve(Buffer.from('late'));
		expect(await reading).toEqual(Buffer.from('late'));
		expect(heldPartialReadBytes()).toBe(0);
	});
});
