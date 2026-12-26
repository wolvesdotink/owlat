/**
 * Shared MTA HTTP client configuration.
 *
 * Single source of truth for resolving the MTA base URL + bearer token from
 * the environment. Used by every outbound/cache-push/delivery-hook action that
 * talks to the MTA over HTTP.
 *
 * The base URL prefers `MTA_INTERNAL_URL` (the in-cluster/private address) and
 * falls back to the public `MTA_API_URL`, mirroring the attachment-scan path.
 * The trailing slash is trimmed so callers can append `/path` directly.
 */

import { v } from 'convex/values';
import { CORRELATION_HEADER, mintCorrelationId } from '@owlat/shared/correlation';
import { validatorDecoder } from '@owlat/worker-protocol/decodeJson';
import type { MtaSendRequest } from '@owlat/mta-protocol/send';
import { getOptional } from '../lib/env';
import { FETCH_TIMEOUTS, fetchWithTimeout } from '../lib/fetchWithTimeout';
import { logError, logWarn } from '../lib/runtimeLog';
import { warnScanSkipped } from '../lib/scannerHealth';

export interface MtaConfig {
	baseUrl: string;
	apiKey: string;
}

/**
 * The MTA base URL alone, for the one endpoint that needs no key (`/health`).
 * Null when neither URL is set; trailing slashes are trimmed.
 */
export function getMtaBaseUrl(): string | null {
	const baseUrl = getOptional('MTA_INTERNAL_URL') ?? getOptional('MTA_API_URL');
	return baseUrl ? baseUrl.replace(/\/+$/, '') : null;
}

export function getMtaConfig(): MtaConfig | null {
	const baseUrl = getMtaBaseUrl();
	const apiKey = getOptional('MTA_API_KEY');
	if (!baseUrl || !apiKey) return null;
	return { baseUrl, apiKey };
}

/** Default bound on one {@link mtaFetch} round trip. */
export const MTA_FETCH_TIMEOUT_MS = 10_000;

/**
 * An authenticated request to the MTA: `path` (starting with `/`, query string
 * included) is joined onto the base URL, the bearer header is set, and the
 * request is aborted when no response has arrived after `timeoutMs`, so a hung
 * MTA cannot hold the action until the Convex runtime kills it. Rejects on a
 * network failure or the timeout; the status is the caller's to judge.
 *
 * Every call carries an `x-owlat-correlation` header: the caller's own when it
 * set one in `init.headers`, else a fresh id, so the MTA's log lines for the
 * request can be found from either side.
 */
export async function mtaFetch(
	config: MtaConfig,
	path: string,
	init: RequestInit = {},
	timeoutMs: number = MTA_FETCH_TIMEOUT_MS
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set('Authorization', `Bearer ${config.apiKey}`);
	if (!headers.has(CORRELATION_HEADER)) headers.set(CORRELATION_HEADER, mintCorrelationId('mta'));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(`${config.baseUrl}${path}`, {
			...init,
			headers,
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timer);
	}
}

/** A post the MTA did not take: the HTTP status, or null when no answer came back. */
export interface MtaPostRefusal {
	status: number | null;
	detail: string;
}

/**
 * Post one message to the MTA's personal-mail intake. Null when the MTA took
 * it; never throws. `request` is typed against the wire's one declaration, so a
 * field renamed on the MTA side stops compiling in every producer.
 */
export async function postPostboxMessage(
	mta: MtaConfig,
	request: MtaSendRequest,
	correlation: Record<string, string>
): Promise<MtaPostRefusal | null> {
	try {
		const res = await fetchWithTimeout(
			`${mta.baseUrl}/send/postbox`,
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${mta.apiKey}`,
					...correlation,
				},
				body: JSON.stringify(request),
			},
			FETCH_TIMEOUTS.mtaIntake
		);
		if (res.ok) return null;
		const body = await res.text().catch(() => '');
		return { status: res.status, detail: body.slice(0, 200) };
	} catch (err) {
		return { status: null, detail: err instanceof Error ? err.message : String(err) };
	}
}

export interface MailSyncConfig {
	baseUrl: string;
	apiKey: string;
}

/**
 * Resolve the mail-sync worker base URL + bearer token — the transport a
 * connected external (BYO IMAP/SMTP) mailbox sends and receives through. Single
 * source of truth for "is the external worker configured?": null iff either
 * `MAIL_SYNC_API_URL` or `MAIL_SYNC_API_KEY` is unset. The trailing slash is
 * trimmed so callers can append `/path` directly.
 */
export function getMailSyncConfig(): MailSyncConfig | null {
	const baseUrl = getOptional('MAIL_SYNC_API_URL');
	const apiKey = getOptional('MAIL_SYNC_API_KEY');
	if (!baseUrl || !apiKey) return null;
	return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey };
}

/**
 * Ask the mail-sync worker to re-read its connectable accounts now (its
 * `POST /reconcile`), so a mailbox that was just connected, or whose
 * credentials were just replaced, starts syncing at once instead of on the
 * worker's next reconcile tick — up to 30 s later by default.
 *
 * Best effort and never throws: the tick still picks the account up if the
 * worker is down, unconfigured, or an older build without the route (404).
 * Returns whether the worker acknowledged the poke.
 */
export async function pokeMailSyncReconcile(): Promise<boolean> {
	const mailSync = getMailSyncConfig();
	if (!mailSync) return false;
	try {
		const res = await fetchWithTimeout(
			`${mailSync.baseUrl}/reconcile`,
			{ method: 'POST', headers: { Authorization: `Bearer ${mailSync.apiKey}` } },
			FETCH_TIMEOUTS.internalPush
		);
		if (res.ok) return true;
		logWarn(`[mail-sync] reconcile poke answered HTTP ${res.status}; waiting for the next tick`);
	} catch (err) {
		logWarn('[mail-sync] reconcile poke failed; waiting for the next tick:', err);
	}
	return false;
}

/**
 * Ask the mail-sync worker to sync these accounts now (its `POST /sync`): the
 * user pressed "Check for mail". Never throws; false when the worker is not
 * configured, unreachable or answered with an error, which the caller reports
 * to the user, since the click otherwise looks like it worked.
 */
export async function pokeMailSyncCheck(accountIds: readonly string[]): Promise<boolean> {
	const mailSync = getMailSyncConfig();
	if (!mailSync || accountIds.length === 0) return false;
	try {
		const res = await fetchWithTimeout(
			`${mailSync.baseUrl}/sync`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${mailSync.apiKey}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ accountIds }),
			},
			FETCH_TIMEOUTS.internalPush
		);
		if (res.ok) return true;
		logWarn(`[mail-sync] check-for-mail poke answered HTTP ${res.status}`);
	} catch (err) {
		logWarn('[mail-sync] check-for-mail poke failed:', err);
	}
	return false;
}

/** The scanner's answer to `POST /scan/attachment`. */
const decodeAttachmentScanResponse = validatorDecoder(
	v.object({
		clean: v.boolean(),
		virus: v.optional(v.string()),
		reason: v.optional(v.string()),
		skipped: v.optional(v.boolean()),
		/**
		 * WHICH gate answered. The endpoint runs its file-type allowlist BEFORE
		 * ClamAV and answers a refusal with the same `clean: false` shape a virus
		 * gets, tagged `'file_type_validation'` (see `apps/mta/src/routes/scan.ts`).
		 * Without reading it, a file the type gate refuses comes back
		 * indistinguishable from a trojan.
		 */
		stage: v.optional(v.string()),
		/** With `skipped`: false when no scanner runs beside the MTA, true when one stopped answering. */
		hasScanner: v.optional(v.boolean()),
	})
);

/** The `stage` the MTA tags a refusal from its file-type allowlist with. */
const FILE_TYPE_REFUSAL_STAGE = 'file_type_validation';

/**
 * Longest `X-Filename` value this client will ever send, in header characters.
 *
 * A filename is SENDER-CHOSEN and `@owlat/shared/mailMime` surfaces it
 * unbounded: chained RFC 2047 encoded words and RFC 2231 continuations both
 * decode to one long string, and a folded plain-ASCII parameter unfolds
 * verbatim. Percent-encoding a 2,000-character Cyrillic name produces ~13 KB of
 * header, and the MTA serves `/scan/attachment` through `@hono/node-server` on
 * Node's default `--max-http-header-size` of 16 KiB: the server answers 431
 * before the route runs, the client reads `!res.ok` as a fail-open skip, and
 * the file is never scanned while its download stays live. On the personal
 * mailbox it is worse — a single-leaf message then has nobody having answered,
 * so the no-scanner fallback hands the UNSCANNED bytes to the model.
 *
 * So the bound is on THIS side, where the sentence "this is not a filename any
 * more" can be said once for every scan site. 1 KiB leaves Node's whole header
 * block an order of magnitude of room, and the MTA only uses the name for
 * `validateFile` and its log line.
 */
const MAX_FILENAME_HEADER_CHARS = 1024;

/** How much of that budget the EXTENSION may take — the part the gate judges. */
const MAX_EXTENSION_HEADER_CHARS = 64;

/**
 * Percent-encode as much of `value` as fits in `budget` header characters,
 * cutting between code points so the MTA's `decodeURIComponent` never meets
 * half an escape.
 */
function encodeWithinBudget(value: string, budget: number): string {
	let out = '';
	for (const char of value) {
		const piece = encodeURIComponent(char);
		if (out.length + piece.length > budget) break;
		out += piece;
	}
	return out;
}

/**
 * The attachment's filename, as a value that can legally be an HTTP header.
 *
 * AN HTTP HEADER VALUE IS A ByteString: every code unit has to be ≤ U+00FF, and
 * CR, LF and NUL are refused outright. A filename is SENDER-CHOSEN and arrives
 * already RFC 2047-decoded (`@owlat/shared/mailMime`), so `рахунок.pdf`,
 * `請求書.pdf` and a header-injection attempt all make a real `fetch` THROW
 * before it opens a socket — and the catch below turns every throw into
 * `'skipped'`. That is a scanner bypass one encoded-word away: attach
 * `=?UTF-8?B?…?=.exe`, and the bytes are never scanned while the download stays
 * live. (The suites could not see it because a `vi.fn` stub never validates a
 * header value; `stubScanner` now builds a real `Headers` first.)
 *
 * Percent-encoded rather than stripped so the MTA still sees the real name: the
 * encoding leaves every ASCII letter, digit and `.` alone, so the extension the
 * file-type allowlist judges is untouched — `invoice.pdf.exe` goes over the
 * wire verbatim — while nothing sender-chosen can throw or inject. The MTA
 * decodes it (`apps/mta/src/routes/scan.ts`); an MTA too old to decode sees a
 * mangled non-ASCII name and still judges the right extension.
 *
 * BOUNDED, and the EXTENSION is what survives. The stem is truncated to
 * whatever is left of {@link MAX_FILENAME_HEADER_CHARS} after the extension,
 * because the extension is the half the file-type allowlist judges — an
 * `invoice.pdf.exe` under a 17,000-character stem still arrives as an `.exe`.
 * Truncation can never turn one extension into another: the split is on the
 * LAST dot with a name after it, and what precedes it is cut.
 */
function encodeFilenameHeader(filename: string): string {
	// The extension stands before any dots, spaces and invisible characters at the
	// end, which the MTA ignores too (`programFileReason`).
	const name = filename.replace(/(?<![.\s\p{Cc}\p{Cf}])[.\s\p{Cc}\p{Cf}]+$/u, '');
	const dot = name.lastIndexOf('.');
	const extension =
		dot > 0 ? encodeWithinBudget(filename.slice(dot), MAX_EXTENSION_HEADER_CHARS) : '';
	const stem = dot > 0 ? filename.slice(0, dot) : filename;
	return encodeWithinBudget(stem, MAX_FILENAME_HEADER_CHARS - extension.length) + extension;
}

/**
 * Normalized verdict from {@link scanAttachmentBytes}. The three outbound /
 * inbound scan sites each interpret this per their own policy:
 *   - `'infected'` — confirmed malware. The reason is the scanner's virus name
 *     / message. Callers decide: throw a typed error (postbox outbound),
 *     short-circuit the aggregate to infected (inbound), or throw a flagged
 *     error inline (the campaign worker).
 *   - `'skipped'` — the scanner was not configured, unreachable, errored, or
 *     explicitly skipped this file. ALREADY surfaced via
 *     `scannerHealth.warnScanSkipped` inside the client (except the
 *     not-configured case, which is silent by design). Fail-open: the caller
 *     proceeds without a clean assertion.
 *   - `'refused'` — the endpoint's file-type allowlist would not pass this
 *     file through, and ClamAV never ran. NOT a malware finding: the reason is
 *     a policy sentence about the type, and a caller that renders it as
 *     "malware was found" is lying about a customer's legacy Word document.
 *   - `'clean'` — the file was scanned and came back clean.
 */
export type AttachmentScanVerdict =
	| { kind: 'clean' }
	| { kind: 'infected'; reason: string }
	| { kind: 'refused'; reason: string }
	| {
			kind: 'skipped';
			reason?: string;
			/** False when the MTA has no scanner to wait for; absent when it did not say. */
			hasScanner?: boolean;
	  };

/**
 * POST a single attachment's bytes to the MTA `/scan/attachment` endpoint and
 * normalize the outcome to an {@link AttachmentScanVerdict}.
 *
 * This is the SINGLE source for the scan POST (URL, headers, body framing) and
 * for the fail-open contract: every non-infected failure mode — scanner not
 * configured, HTTP error, network/parse error, explicit `skipped` — resolves to
 * `'skipped'` rather than throwing, and (except the silent not-configured case)
 * is surfaced once via `scannerHealth.warnScanSkipped`. ClamAV unavailability
 * must never wedge a send/deliver path; only a CONFIRMED-infected verdict gives
 * the caller something to gate on, and even then the gating POLICY (throw /
 * aggregate / flag) stays at the call site.
 *
 * Pure over its `mta` arg (no Convex ctx), so it can be unit-tested with a
 * `fetch` spy — mirroring `mail/delivery.scanInboundAttachments`.
 *
 * `policy: 'received'` is for files out of received mail that go out again: the
 * type gate then refuses programs and scripts only, because received mail holds
 * many types nobody uploads (signatures, attached messages, `winmail.dat`). An
 * MTA that does not know it applies the upload allowlist.
 */
export async function scanAttachmentBytes(
	mta: MtaConfig | null,
	filename: string,
	data: Uint8Array,
	policy: 'upload' | 'received' = 'upload'
): Promise<AttachmentScanVerdict> {
	if (!mta) return { kind: 'skipped' }; // scanner not configured → fail-open, silent

	try {
		const res = await fetchWithTimeout(
			`${mta.baseUrl}/scan/attachment`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${mta.apiKey}`,
					'Content-Type': 'application/octet-stream',
					'X-Filename': encodeFilenameHeader(filename),
					...(policy === 'received' ? { 'X-File-Policy': policy } : {}),
				},
				body: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
			},
			FETCH_TIMEOUTS.attachmentScan
		);

		if (!res.ok) {
			// Scanner reachable but errored (e.g. 503) → fail open, surfaced.
			const reason = `scanner returned HTTP ${res.status}`;
			warnScanSkipped(filename, reason);
			return { kind: 'skipped', reason };
		}

		const decoded = decodeAttachmentScanResponse(await res.json());
		if (!decoded.ok) {
			// An answer this build cannot read is an unavailable scanner, not a
			// verdict: fail open, surfaced, like an unparseable body.
			const reason = `scanner returned an unreadable answer (${decoded.issue})`;
			warnScanSkipped(filename, reason);
			return { kind: 'skipped', reason };
		}
		const result = decoded.value;
		if (!result.clean && !result.skipped) {
			// The type gate, not the virus gate. Told apart HERE, once, because
			// the difference decides whether a message is quarantined and its
			// reader told malware was found in it.
			if (result.stage === FILE_TYPE_REFUSAL_STAGE) {
				return {
					kind: 'refused',
					reason: result.reason ?? 'file type not accepted',
				};
			}
			return {
				kind: 'infected',
				reason: result.reason ?? result.virus ?? 'unknown threat',
			};
		}
		if (result.skipped) {
			warnScanSkipped(filename, result.reason);
			return { kind: 'skipped', reason: result.reason, hasScanner: result.hasScanner };
		}
		return { kind: 'clean' };
	} catch (err) {
		// Network / DNS / parse failure → fail open, but surface the skip.
		const reason = err instanceof Error ? err.message : String(err);
		logError(`[mta] attachment scan unavailable for ${filename}:`, err);
		warnScanSkipped(filename, reason);
		return { kind: 'skipped', reason };
	}
}
