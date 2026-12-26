/**
 * MTA attachment-scan client (helper) — `mail/mtaClient.ts` `scanAttachmentBytes`.
 *
 * The three outbound/inbound scan sites (postbox outbound, inbound delivery,
 * campaign worker) used to inline the identical `/scan/attachment` POST +
 * fail-open three times — and had drifted on config plumbing. This pins the
 * single client:
 *   - SUCCESS: a clean verdict round-trips; an infected verdict surfaces the
 *     reason WITHOUT throwing (the gating policy stays at the call site).
 *   - SCANNER-DOWN FAIL-OPEN: a not-configured MTA, an HTTP error, and a
 *     network/parse error all resolve to `'skipped'` (never throw), so ClamAV
 *     unavailability can't wedge a send/deliver path.
 *
 * Pure over its `mta` arg, so a plain `fetch` spy is enough — no convex-test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scanAttachmentBytes } from '../mail/mtaClient';
import { FETCH_TIMEOUTS } from '../lib/fetchWithTimeout';
import * as scannerHealth from '../lib/scannerHealth';
import { readScanRequest } from '../mail/__tests__/scannerStub.testlib';

const MTA = { baseUrl: 'https://mta.test', apiKey: 'secret' };
const DATA = Buffer.from('attachment bytes');

interface ScanResponseBody {
	clean: boolean;
	virus?: string;
	reason?: string;
	skipped?: boolean;
}

/** Spy `fetch` returning a canned `/scan/attachment` body or an HTTP error. */
function mockScan(response: ScanResponseBody | { httpStatus: number }): {
	calls: Array<{ url: string; filename?: string; auth?: string }>;
} {
	const calls: Array<{ url: string; filename?: string; auth?: string }> = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		const request = readScanRequest(url, init as RequestInit | undefined);
		calls.push({
			url: request.url,
			filename: request.filename,
			auth: request.authorization ?? undefined,
		});
		if ('httpStatus' in response) {
			return new Response('scanner down', { status: response.httpStatus });
		}
		return new Response(JSON.stringify(response), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	});
	return { calls };
}

describe('scanAttachmentBytes', () => {
	beforeEach(() => {
		scannerHealth._resetScannerWarnThrottle();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('SUCCESS: a clean verdict round-trips and the POST is well-formed', async () => {
		const { calls } = mockScan({ clean: true });

		const verdict = await scanAttachmentBytes(MTA, 'invoice.pdf', DATA);

		expect(verdict).toEqual({ kind: 'clean' });
		// The POST hit the right endpoint with the bearer + filename headers.
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe('https://mta.test/scan/attachment');
		expect(calls[0]?.filename).toBe('invoice.pdf');
		expect(calls[0]?.auth).toBe('Bearer secret');
	});

	it('asks for the policy of received files only when told to', async () => {
		const policies: Array<string | null> = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
			policies.push(new Headers(init?.headers).get('X-File-Policy'));
			return new Response(JSON.stringify({ clean: true }));
		});
		await scanAttachmentBytes(MTA, 'invoice.pdf', DATA);
		await scanAttachmentBytes(MTA, 'winmail.dat', DATA, 'received');
		expect(policies).toEqual([null, 'received']);
	});

	it('SUCCESS: an infected verdict surfaces the reason and does NOT throw', async () => {
		mockScan({ clean: false, virus: 'Eicar-Signature' });

		const verdict = await scanAttachmentBytes(MTA, 'eicar.com', DATA);

		// The client classifies but does not gate — the caller decides what to do.
		expect(verdict).toEqual({ kind: 'infected', reason: 'Eicar-Signature' });
	});

	it('SUCCESS: an explicit skipped verdict fails open and surfaces the skip', async () => {
		const warnSpy = vi.spyOn(scannerHealth, 'warnScanSkipped');
		mockScan({ clean: false, skipped: true, reason: 'too large' });

		const verdict = await scanAttachmentBytes(MTA, 'big.bin', DATA);

		expect(verdict).toEqual({ kind: 'skipped', reason: 'too large' });
		expect(warnSpy).toHaveBeenCalledWith('big.bin', 'too large');
	});

	it('FAIL-OPEN: a not-configured MTA resolves to skipped without a fetch', async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch');

		const verdict = await scanAttachmentBytes(null, 'invoice.pdf', DATA);

		expect(verdict).toEqual({ kind: 'skipped' });
		// Not configured → no network call at all (and silent, by design).
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('FAIL-OPEN: scanner-down (HTTP 503) resolves to skipped and is surfaced', async () => {
		const warnSpy = vi.spyOn(scannerHealth, 'warnScanSkipped');
		mockScan({ httpStatus: 503 });

		const verdict = await scanAttachmentBytes(MTA, 'invoice.pdf', DATA);

		expect(verdict.kind).toBe('skipped');
		expect(warnSpy).toHaveBeenCalled();
		expect(String(warnSpy.mock.calls[0]?.[1])).toContain('HTTP 503');
	});

	it.each([
		['a verdict without `clean`', {}],
		['a `clean` that is not a boolean', { clean: 'false' }],
		['a JSON scalar', 1],
	])('FAIL-OPEN: an answer with %s is an unreadable scanner, not a verdict', async (_l, body) => {
		const warnSpy = vi.spyOn(scannerHealth, 'warnScanSkipped');
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify(body), { status: 200 })
		);

		const verdict = await scanAttachmentBytes(MTA, 'invoice.pdf', DATA);

		expect(verdict.kind).toBe('skipped');
		expect(warnSpy).toHaveBeenCalledWith('invoice.pdf', expect.stringContaining('unreadable'));
	});

	it('FAIL-OPEN: a network/parse error resolves to skipped and is surfaced', async () => {
		const warnSpy = vi.spyOn(scannerHealth, 'warnScanSkipped');
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));

		const verdict = await scanAttachmentBytes(MTA, 'invoice.pdf', DATA);

		expect(verdict).toEqual({ kind: 'skipped', reason: 'ECONNREFUSED' });
		expect(warnSpy).toHaveBeenCalled();
	});

	it('FAIL-OPEN: a scanner that never answers is cut off at the scan deadline and surfaced', async () => {
		const warnSpy = vi.spyOn(scannerHealth, 'warnScanSkipped');
		let signal: AbortSignal | null | undefined;
		// The hung scanner: the request ends only when its signal fires.
		vi.spyOn(globalThis, 'fetch').mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					signal = init?.signal;
					signal?.addEventListener('abort', () => reject(signal!.reason));
				})
		);
		const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(new DOMException('aborted', 'TimeoutError')), 5);
			return controller.signal;
		});

		const verdict = await scanAttachmentBytes(MTA, 'invoice.pdf', DATA);

		expect(timeoutSpy).toHaveBeenCalledWith(FETCH_TIMEOUTS.attachmentScan);
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(verdict).toEqual({
			kind: 'skipped',
			reason: `Request timed out after ${FETCH_TIMEOUTS.attachmentScan} ms`,
		});
		expect(warnSpy).toHaveBeenCalled();
	});

	it('sends a CRLF in a filename as something a header can hold', async () => {
		// A raw CR or LF in a header value makes `fetch` THROW before it opens a
		// socket, and the catch above turns every throw into a fail-open skip —
		// so a name a sender crafted to look like header injection was really a
		// way to have the bytes never scanned. This is the level the claim can
		// be made at: the name goes into the client verbatim, and `Headers`
		// inside `readScanRequest` refuses it unless the client encoded it.
		const { calls } = mockScan({ clean: true });

		const verdict = await scanAttachmentBytes(MTA, 'a.pdf\r\nX-Injected: 1', DATA);

		expect(verdict).toEqual({ kind: 'clean' });
		expect(calls).toHaveLength(1);
		// Decoded at the MTA it is the sender's name again — inert, because it
		// only ever travelled as one header VALUE.
		expect(calls[0]?.filename).toBe('a.pdf\r\nX-Injected: 1');
	});

	it.each(['.js.', '.js. \u200b', `.js${' '.repeat(2_000)}`])(
		'keeps the extension of a long name that ends in %j',
		async (ending) => {
			const { calls } = mockScan({ clean: true });
			await scanAttachmentBytes(MTA, `${'請'.repeat(120)}${ending}`, DATA);
			expect(calls[0]?.filename).toMatch(/^請+\.js[.\s\u200b]*$/);
		}
	);

	it('bounds a filename the sender made too long for an HTTP header', async () => {
		// `mailMime` surfaces a decoded filename unbounded. Unbounded
		// percent-encoding put ~13 KB in one header value, and the MTA's own
		// server answers 431 past Node's 16 KiB limit — a fail-open skip on any
		// file, chosen by the sender. `readScanRequest` refuses an oversized
		// value for the same reason, so an unbounded encoding fails here too.
		const { calls } = mockScan({ clean: true });

		const verdict = await scanAttachmentBytes(MTA, `${'рахунок'.repeat(300)}.pdf`, DATA);

		expect(verdict).toEqual({ kind: 'clean' });
		// Truncated in the STEM: the extension the file-type gate judges is
		// exactly what a truncation must never eat.
		expect(calls[0]?.filename?.endsWith('.pdf')).toBe(true);
		expect(calls[0]?.filename!.length).toBeLessThan(300 * 7);
	});
});
