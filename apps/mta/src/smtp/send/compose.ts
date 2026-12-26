/**
 * Compose + sign phase: build the exact wire bytes for a job ONCE.
 *
 * The structured job is composed (or a finished message taken as it is: sealed
 * mail from the job, an author's own message from the shared store),
 * then DKIM-signed over those bytes, and the SAME buffer is retried across every
 * MX host and TLS profile — byte-identical, DKIM-stable retries. A later queue
 * attempt of the same job composes the same bytes again (see `messageIdentity`).
 * The phase also resolves the VERP return path and the RFC 9477 complaint-feedback pair that
 * ride on it.
 */

import { createHash, createHmac } from 'node:crypto';
import type Redis from 'ioredis';
import {
	buildDkimSignatureLine,
	composeMessage,
	htmlToPlainText,
	signMessage,
	type ComposeAttachment,
} from '@owlat/mail-message';
import { extractDomainOrNull } from '@owlat/shared';
import type { MtaConfig } from '../../config.js';
import type { EmailAttachment, EmailJob } from '../../types.js';
import { logger } from '../../monitoring/logger.js';
import { cfblEmissionsTotal, dkimEd25519SignaturesTotal } from '../../monitoring/collector.js';
import { buildVerpAddress } from '../../bounce/verp.js';
import {
	CFBL_ADDRESS_HEADER,
	CFBL_FEEDBACK_ID_HEADER,
	buildCfblHeaders,
	type CfblHeaderResult,
} from '../../bounce/cfblAddress.js';
import {
	DkimSignatureUnavailableError,
	getDkimOptions,
	resolveRequiredDkimKey,
	type DkimSigningKey,
} from '../dkim.js';
import { getReturnPathHost } from '../dkimStore.js';
import { resolveOptionalEd25519Key } from '../dkimEd25519.js';
import { buildUnsubscribeAddress } from '@owlat/shared/verp';
import { resolveSignedTokenKey } from '../../bounce/signedToken.js';
import { readContent, readStoredAttachments } from '../../queue/contentStore.js';

/** The one payload every delivery attempt for this job writes. */
export interface SignedMessage {
	/** Composed-and-signed RFC 822 bytes, retried unchanged across MX hosts. */
	signedBytes: Buffer;
	/** MAIL FROM: the VERP return path, on this domain's feedback host. */
	verpAddress: string;
	/** Signing domain, or undefined when the message ships unsigned. */
	dkimDomain: string | undefined;
}

/** Lowercased CFBL field names the caller may never set (RFC 9477 §4). */
const RESERVED_CFBL_HEADER_KEYS: ReadonlySet<string> = new Set([
	CFBL_ADDRESS_HEADER.toLowerCase(),
	CFBL_FEEDBACK_ID_HEADER.toLowerCase(),
]);

/**
 * Drop every caller-supplied CFBL field, whatever its letter case.
 *
 * RFC 5322 field names are case-INSENSITIVE, so merging `{...job.headers,
 * ...feedbackHeaders}` is not enough on its own: a `cfbl-address` key is a
 * different object key from `CFBL-Address` and survives the spread, and the
 * composer only de-duplicates structural headers. The wire would then carry an
 * attacker-chosen complaint address ALONGSIDE the signed one, and RFC 9477
 * defines no tiebreak for duplicates — a provider may pick either, or discard
 * both. Either outcome hands a tenant the ability to redirect or silence its own
 * complaint feedback.
 *
 * The strip is UNCONDITIONAL: it runs even when we emit no CFBL pair of our own
 * (no signing key, unaligned host), because an unsigned complaint handle that we
 * cannot verify is strictly worse than no handle at all.
 */
function withoutCfblHeaders(
	headers: Record<string, string> | undefined
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const entries = Object.entries(headers).filter(
		([name]) => !RESERVED_CFBL_HEADER_KEYS.has(name.toLowerCase())
	);
	return entries.length === Object.keys(headers).length ? headers : Object.fromEntries(entries);
}

/**
 * Put the signed `mailto:` unsubscribe target in front of the message's HTTPS
 * one-click target (RFC 2369 lists both; mailto first is the convention). Some
 * clients and gateways act only on a mailto target, and their users would
 * otherwise reach for "report spam". `List-Unsubscribe-Post` is left alone: it
 * applies to the HTTPS target only (RFC 8058).
 *
 * Only when Convex asked for it, which it does for marketing mail only and only
 * when it can process the resulting `unsubscribed` event; only on a header that
 * already carries an HTTPS target; and never without a signing key. The address
 * is on the VERP host, where `bounce/recipientGate.ts` accepts it.
 */
function withMailtoUnsubscribe(
	job: EmailJob,
	feedbackHost: string,
	signedAt: number
): Record<string, string> | undefined {
	const headers = job.headers;
	if (job.listUnsubscribeMailto !== true || !headers) return headers;
	const name = Object.keys(headers).find((key) => key.toLowerCase() === 'list-unsubscribe');
	const value = name ? headers[name] : undefined;
	if (!name || !value || !/<https:\/\//i.test(value) || /<mailto:/i.test(value)) return headers;
	const address = buildUnsubscribeAddress(
		job.messageId,
		feedbackHost,
		resolveSignedTokenKey(),
		signedAt
	);
	return address ? { ...headers, [name]: `<mailto:${address}>, ${value}` } : headers;
}

/**
 * The parts of a message that must not change between queue attempts.
 *
 * Every attempt (an MX retry, a defer re-enqueue, a Convex retry under the same
 * message id) composes again, so anything the composer would otherwise draw
 * from the clock or from randomness has to come from the job instead. With the
 * same date, Message-ID and boundaries every attempt writes the same bytes and,
 * under an unchanged key, the same DKIM signature: a receiver that saw a
 * deferred copy recognises the retry as the same message.
 *
 * The date is when the message was first enqueued, clamped to now so a skewed
 * producer clock never dates mail in the future (a DKIM `t=` from the future
 * fails verification). A legacy job without `firstEnqueuedAt` takes now.
 *
 * The boundary seed is an HMAC of the message id under `MTA_SECRET`, not the
 * bare id: the composer rejects a body line equal to a boundary delimiter, and
 * a boundary anyone could predict would let a merged template value make the
 * message fail to compose.
 */
interface MessageIdentity {
	date: Date;
	boundarySeed: string;
	messageIdLocalPart: string;
}

function messageIdentity(job: EmailJob, mtaSecret: string, now: number): MessageIdentity {
	const date = new Date(Math.min(job.firstEnqueuedAt ?? now, now));
	const boundarySeed = createHmac('sha256', mtaSecret)
		.update(`mime-boundary:${job.messageId}`)
		.digest('hex')
		.slice(0, 32);
	// The job id may hold characters a Message-ID cannot (`:` in some idempotency
	// keys), so the local part is a digest of it rather than the id itself.
	const messageIdLocalPart = createHash('sha256').update(job.messageId).digest('hex').slice(0, 32);
	return { date, boundarySeed, messageIdLocalPart };
}

function headerOf(job: EmailJob, lowerName: string): string | undefined {
	const key = Object.keys(job.headers ?? {}).find((name) => name.toLowerCase() === lowerName);
	return key ? job.headers?.[key] : undefined;
}

/**
 * The opaque send id, for tracing a reported message by hand. Every recipient can
 * read it, so it names no organization: bounces and complaints get that from the
 * record `bounce/feedbackProvenance.ts` keeps for the send.
 */
function tracingHeaders(job: EmailJob): Record<string, string> {
	return { 'X-Owlat-Message-Id': job.messageId };
}

/**
 * The author's finished message with our own fields on top. Everything below
 * them stays byte for byte what the author's side built.
 */
function withOwnHeaders(message: Buffer, headers: Record<string, string>): Buffer {
	const block = Object.entries(headers)
		.map(([name, value]) => `${name}: ${value.replace(/[\r\n]+/g, ' ')}\r\n`)
		.join('');
	return Buffer.concat([Buffer.from(block, 'utf8'), message]);
}

/**
 * Compose a structured (non-sealed) job into RFC 822 bytes via
 * `@owlat/mail-message`. Preserves the historic payload: html/text (with an
 * HTML-derived fallback), decoded attachments, the tracing
 * headers, the VERP envelope, and a From-aligned Message-ID (a caller-supplied
 * Message-ID header wins). Date, Message-ID and boundaries come from
 * {@link messageIdentity}.
 *
 * `feedbackHeaders` carries the RFC 9477 CFBL pair. Any caller-supplied CFBL
 * field is STRIPPED from `job.headers` first — see {@link withoutCfblHeaders} —
 * so a tenant can neither displace nor duplicate the signed one.
 */
function composeStructured(
	job: EmailJob,
	identity: MessageIdentity,
	verpAddress: string,
	feedbackHeaders: Record<string, string>,
	files: EmailAttachment[] | undefined
): { raw: Buffer } {
	const suppliedMessageId = headerOf(job, 'message-id');
	const fromDomain = extractDomainOrNull(job.from) ?? '';

	const attachments: ComposeAttachment[] | undefined =
		files && files.length > 0
			? files.map((a) => ({
					filename: a.filename,
					contentType: a.contentType,
					isInline: false,
					data: Buffer.from(a.contentBase64, 'base64'),
				}))
			: undefined;

	const callerHeaders = withoutCfblHeaders(job.headers);
	// The composer drops the threading fields from `headers`; it takes them here.
	const inReplyTo = headerOf(job, 'in-reply-to');
	const references = headerOf(job, 'references');

	return composeMessage({
		from: job.from,
		to: [job.to],
		subject: job.subject,
		html: job.html,
		// Always ship a non-empty text part (multipart/alternative deliverability,
		// RFC 8058 §4): the explicit text when supplied, else an HTML-derived
		// fallback — the historic behaviour.
		text: job.text || htmlToPlainText(job.html),
		...(job.replyTo ? { replyTo: job.replyTo } : {}),
		...(attachments ? { attachments } : {}),
		...(inReplyTo ? { inReplyTo } : {}),
		...(references ? { references } : {}),
		headers: { ...callerHeaders, ...feedbackHeaders, ...tracingHeaders(job) },
		// A caller-supplied Message-ID wins; otherwise a From-aligned one derived
		// from the job id (only when the From carries a domain — else the composer
		// derives one from the From addr-spec).
		...(suppliedMessageId !== undefined
			? { messageId: suppliedMessageId }
			: fromDomain
				? { messageId: `<${identity.messageIdLocalPart}@${fromDomain}>` }
				: {}),
		date: identity.date,
		boundarySeed: identity.boundarySeed,
		envelope: { from: verpAddress, to: [job.to] },
	});
}

function hasDate(message: Buffer): boolean {
	const headerEnd = message.indexOf('\r\n\r\n');
	return /^date[ \t]*:/im.test(message.toString('latin1', 0, Math.max(0, headerEnd)));
}

/** The unsigned message a job sends. */
async function unsignedBytes(
	job: EmailJob,
	redis: Redis,
	identity: MessageIdentity,
	verpAddress: string,
	feedbackHeaders: Record<string, string>
): Promise<Buffer> {
	if (job.sealedMimeBase64) return Buffer.from(job.sealedMimeBase64, 'base64');
	if (job.contentId) {
		const message = await readContent(redis, job.contentId);
		return withOwnHeaders(message, {
			// A mail client may leave the Date out. The job's own date is the same for
			// every attempt; one written when the client submits would differ when it
			// submits again.
			...(hasDate(message) ? {} : { Date: identity.date.toUTCString().replace(/GMT$/, '+0000') }),
			...tracingHeaders(job),
			...feedbackHeaders,
		});
	}
	const files = job.storedAttachments
		? await readStoredAttachments(redis, job.storedAttachments.contentId)
		: job.attachments;
	return composeStructured(job, identity, verpAddress, feedbackHeaders, files).raw;
}

/**
 * DKIM-sign the message into the exact wire bytes.
 *
 * Without `requireDkimSignature`, a missing DKIM key ships the message UNSIGNED
 * and a signing failure falls back to the unsigned bytes rather than a corrupt
 * signature. With it, a signing failure throws {@link DkimSignatureUnavailableError}
 * and nothing is sent: the domain's DMARC policy would reject the unsigned copy.
 *
 * `signed` reports what actually happened to THESE bytes, not what was
 * configured: it is false both when no key exists and when signing threw. The
 * CFBL emission outcome is derived from it (RFC 9477 §3.1.4 — an unsigned
 * message carrying the pair is a header no conforming provider acts on), so
 * "a key is configured" is not a good enough answer.
 */
function buildSignedBytes(
	job: EmailJob,
	raw: Buffer,
	identity: MessageIdentity,
	dkimConfig: DkimSigningKey | undefined,
	ed25519Key: DkimSigningKey | undefined
): { bytes: Buffer; signed: boolean } {
	if (!dkimConfig) return { bytes: raw, signed: false };
	try {
		// `t=` is the message date too, so a retry signs to the same signature.
		const rsaSigned = signMessage(raw, dkimConfig, identity.date.getTime());
		return {
			bytes: ed25519Key ? withEd25519Signature(rsaSigned, raw, ed25519Key, identity) : rsaSigned,
			signed: true,
		};
	} catch (err) {
		if (job.requireDkimSignature === true) {
			logger.error(
				{ err, domain: dkimConfig.domainName, selector: dkimConfig.keySelector },
				'DKIM signing failed for a domain that requires a signature; holding the message'
			);
			throw new DkimSignatureUnavailableError(dkimConfig.domainName, 'sign_failed');
		}
		logger.error(
			{ err, domain: dkimConfig.domainName, selector: dkimConfig.keySelector },
			'DKIM signing failed; shipping message unsigned'
		);
		return { bytes: raw, signed: false };
	}
}

/**
 * Add the Ed25519 signature below the RSA one, or return the RSA-signed bytes
 * unchanged when it cannot be made. Both are computed over the same unsigned
 * `raw`, so the result equals `signMessageWithKeys(raw, [rsa, ed25519])`.
 * Ed25519 signatures are deterministic, so a retry with the same key writes the
 * same bytes.
 */
function withEd25519Signature(
	rsaSigned: Buffer,
	raw: Buffer,
	key: DkimSigningKey,
	identity: MessageIdentity
): Buffer {
	try {
		const line = buildDkimSignatureLine(raw, key, identity.date.getTime());
		dkimEd25519SignaturesTotal.inc({ outcome: 'signed' });
		return Buffer.concat([
			rsaSigned.subarray(0, rsaSigned.length - raw.length),
			Buffer.from(`${line}\r\n`, 'utf8'),
			raw,
		]);
	} catch (err) {
		dkimEd25519SignaturesTotal.inc({ outcome: 'sign_failed' });
		logger.warn(
			{ err, domain: key.domainName, selector: key.keySelector },
			'DKIM Ed25519 signing failed; sending with the RSA signature only'
		);
		return rsaSigned;
	}
}

/**
 * The Ed25519 key for the second signature, only next to an RSA key. Whether
 * it signs can change between two attempts of one message: a record published
 * in between, or a key added or removed. The later attempt then carries one
 * DKIM-Signature more or less, while the RSA signature, Message-ID, Date and
 * body stay byte-identical. That is all retry stability is for: a receiver
 * that saw a deferred copy still recognises the same message, and the RSA
 * signature it may have verified still verifies.
 */
async function resolveEd25519Key(
	job: EmailJob,
	redis: Redis,
	rsaKey: DkimSigningKey | undefined
): Promise<DkimSigningKey | undefined> {
	if (!rsaKey) return undefined;
	const resolved = await resolveOptionalEd25519Key(redis, job.dkimDomain, job.organizationId);
	if (resolved.kind === 'key') return resolved.key;
	if (resolved.kind === 'skipped') {
		dkimEd25519SignaturesTotal.inc({ outcome: resolved.reason });
		if (resolved.reason !== 'unpublished') {
			logger.warn(
				{ domain: job.dkimDomain, reason: resolved.reason },
				'DKIM Ed25519 key unusable; sending with the RSA signature only'
			);
		}
	}
	return undefined;
}

async function resolveSigningKey(job: EmailJob, redis: Redis): Promise<DkimSigningKey | undefined> {
	if (job.requireDkimSignature !== true) {
		return getDkimOptions(redis, job.dkimDomain, job.organizationId);
	}
	const resolved = await resolveRequiredDkimKey(redis, job.dkimDomain, job.organizationId);
	if (resolved.kind === 'unavailable') {
		throw new DkimSignatureUnavailableError(job.dkimDomain.toLowerCase(), resolved.cause);
	}
	return resolved.key;
}

/**
 * Resolve the DKIM key, the VERP return path and the CFBL pair for this job,
 * then compose and sign it into the one buffer every attempt writes.
 */
export async function prepareSignedMessage(
	job: EmailJob,
	config: MtaConfig,
	redis: Redis
): Promise<SignedMessage> {
	// Scope the DKIM key to the job's owning organization: a domain key bound to
	// another tenant is refused here, so the message ships unsigned rather than
	// carrying a cross-tenant DKIM signature. A message that requires a signature
	// is refused instead: the dispatch phase checked the key, but it can vanish or
	// be replaced between that check and this one.
	const dkimConfig = await resolveSigningKey(job, redis);
	const ed25519Key = await resolveEd25519Key(job, redis, dkimConfig);

	// VERP return-path host: a sending domain may register its own bounce host,
	// making the MAIL FROM domain per-sending-domain instead of the single global
	// `RETURN_PATH_DOMAIN`. Keyed by the DKIM signing domain (the sender's own
	// domain). Absent → global fallback, so a domain with no override behaves
	// exactly as before. Attribution stays domain-agnostic: the VERP token's HMAC
	// is computed over the message id + time window (never the host), and the
	// bounce server accepts `bounce+…` at every registered per-domain host
	// (bounce/feedbackHosts.ts) — so a DSN arriving at the per-domain host still
	// verifies and suppresses the right recipient (see bounce/verp.ts).
	const perDomainReturnPath = await getReturnPathHost(redis, job.dkimDomain.toLowerCase());
	const feedbackHost = perDomainReturnPath ?? config.returnPathDomain;
	const verpAddress = buildVerpAddress(job.messageId, feedbackHost);

	// RFC 9477 CFBL-Address: advertise a SIGNED complaint address on every
	// composed outbound message. It rides the same host as the VERP return path —
	// that host's MX already points at the bounce SMTP server and `fbl+…` is
	// already accepted at RCPT time — so no new DNS, no new listener and, above
	// all, no bilateral enrollment with any mailbox provider.
	//
	// RFC 9477 §3.1.3: when the CFBL host is not the From domain (or a child of
	// it) the message must carry a SECOND DKIM signature aligned with that host,
	// and we sign once. So the pair is emitted only for a sending domain that has
	// registered its own return-path host; on the shared global host we stay
	// silent rather than publish a header every conforming provider ignores.
	// Silence is the DEFAULT branch (most domains use the shared global host), so
	// the outcome is counted: `mta_cfbl_emissions_total{outcome="host_unaligned"}`
	// is how an operator sees that CFBL is off for a domain, and why. Nothing here
	// can fail a send.
	//
	// Sealed mail short-circuits the whole question: its raw bytes ship verbatim
	// and never reach the composer, so no composed header set can ride them.
	// Counting such a send as `emitted` would report a CFBL-Address that is
	// provably not on the wire, so it gets its own bounded label and the builder
	// is not consulted at all.
	//
	// RFC 9477 §3.1 also requires the RFC5322.From domain to be matched by a
	// VALID DKIM signature, and §3.1.4 says a provider "SHALL NOT send a report
	// message" otherwise. A single-domain self-host whose global return-path
	// domain happens to align with From but which has registered no DKIM key
	// sends unsigned, so `dkimConfig` presence gates emission too — otherwise we
	// would publish exactly the inert, provider-discarded header the unaligned
	// branch already refuses to publish.
	//
	// The pair is signed, so its token window comes from the message date like
	// the rest of the identity: a retry on a later day keeps the same bytes. A
	// complaint about a message delivered late by retries therefore has that
	// many days less of the acceptance window.
	const identity = messageIdentity(job, config.mtaSecret, Date.now());
	// Signed at the message date like the CFBL pair, so a retry keeps its bytes.
	const composedJob = job.sealedMimeBase64
		? job
		: { ...job, headers: withMailtoUnsubscribe(job, feedbackHost, identity.date.getTime()) };
	const cfbl: CfblHeaderResult = job.sealedMimeBase64
		? { outcome: 'sealed_raw', headers: {} }
		: buildCfblHeaders({
				messageId: job.messageId,
				cfblHost: feedbackHost,
				fromDomain: extractDomainOrNull(job.from) ?? '',
				dkimSigned: dkimConfig !== undefined,
				now: identity.date.getTime(),
			});

	const { bytes: signedBytes, signed: dkimSigned } = buildSignedBytes(
		job,
		await unsignedBytes(composedJob, redis, identity, verpAddress, cfbl.headers),
		identity,
		dkimConfig,
		ed25519Key
	);

	// Count the emission only once the bytes exist, and derive the outcome from
	// what actually happened to them. `buildCfblHeaders` was gated on a key being
	// CONFIGURED; signing can still throw, in which case the composer has already
	// embedded the pair and we ship it unsigned. That is precisely the §3.1.4
	// state `no_signature` exists to make visible, so the fallback is relabelled
	// rather than reported as `emitted`. Nothing here can fail a send.
	cfblEmissionsTotal.inc({
		outcome: cfbl.outcome === 'emitted' && !dkimSigned ? 'no_signature' : cfbl.outcome,
	});

	return { signedBytes, verpAddress, dkimDomain: dkimConfig?.domainName };
}
