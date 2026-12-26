/**
 * Enhanced SMTP Response Classifier
 *
 * Classifies outbound SMTP error responses using pattern matching
 * to distinguish between different failure types (greylisting, rate limiting,
 * content rejection, etc.) and determine optimal retry strategies.
 *
 * The MTA's queue takes its retry decisions from it:
 * - Greylisted: retry sooner (2-5 minutes)
 * - Rate limited: back off more (15-30 minutes)
 * - Content or policy rejection: a 5xx is permanent, a 4xx waits 30 minutes
 * - Authentication required: defer with longer delay
 *
 * It is shared because a refusal also reaches us second hand, in a DSN or a
 * relay's webhook. `./bounceCause` reads those with the same patterns, so a
 * receiver's wording blames the same party whoever carried the mail.
 */

import { SENDER_LISTED_PATTERNS } from './bounceClassification';
import type { DestinationProviderKey } from './deliverabilityRouting';
import { SMTP_BLOCK_CATEGORIES, type SmtpFailureCategory } from './smtpBlockCategories';

export interface SmtpClassification {
	/** Failure category */
	category: SmtpFailureCategory;
	/** Whether this failure should be retried */
	retryable: boolean;
	/** Suggested delay in milliseconds before retrying */
	suggestedDelayMs: number;
	/** Whether to count this as a bounce for circuit breaker purposes */
	countAsBounce: boolean;
	/**
	 * Set when a permanent `unknown` refusal says in words that the recipient does
	 * not exist, for receivers that send no enhanced code to do it
	 * (`bounceCause.ts`).
	 */
	recipientUnknown?: true;
	/**
	 * Short operator-facing explanation of what the receiver said and what we
	 * did about it — recognized provider feedback, or a remote-requested retry
	 * interval this classifier had to clamp. Surfaced on the deferral's
	 * delivery-log event, so a clamp is never silent.
	 */
	annotation?: string;
}

interface ProviderFeedbackSignature {
	category: SmtpFailureCategory;
	provider: DestinationProviderKey;
	/** One code, or a pattern for a documented code range. */
	enhancedCode?: string | RegExp;
	/** Read against the reply with its line breaks turned into spaces. */
	responsePattern: RegExp;
	/** The wait after a temporary reply. A final one is not retried. */
	delayMs: number;
	annotation: string;
}

/**
 * Gmail's sender authentication codes: 24 to 40, without 25 (PTR), 28 (rate) and
 * 29 (TLS), which have their own signatures.
 */
const GMAIL_AUTH_CODE = String.raw`[45]\.7\.(?:2[467]|3\d|40)`;
/** The enhanced codes of Microsoft's IP throttling: 4.7.500-699 and 4.7.850-899. */
const MICROSOFT_THROTTLE_CODE = String.raw`4\.7\.(?:[56]\d\d|8[5-9]\d)`;
/** The enhanced codes of a banned sending IP at Microsoft: 5.7.511 and 5.7.606-649. */
const MICROSOFT_BAN_CODE = String.raw`5\.7\.(?:511|60[6-9]|6[1-4]\d)`;

const PROVIDER_FEEDBACK: readonly ProviderFeedbackSignature[] = [
	{
		provider: 'gmail',
		category: 'gmail_rate_limited',
		enhancedCode: '4.7.28',
		responsePattern: /(?:^|\s)4\.7\.28(?:\s|$)/,
		delayMs: 30 * 60_000,
		annotation:
			'Gmail is limiting delivery volume; the shared Gmail throttle bucket was tightened.',
	},
	{
		provider: 'gmail',
		category: 'gmail_ip_identity',
		enhancedCode: /^(?:4\.7\.23|[45]\.7\.25)$/,
		// The wording covers the same refusal under 4.7.0.
		responsePattern: /(?:^|\s)(?:4\.7\.23|[45]\.7\.25)(?:\s|$)|\bptr records?\b/,
		delayMs: 60 * 60_000,
		annotation:
			'Gmail rejected the sending IP identity; verify PTR, forward DNS, and EHLO alignment.',
	},
	{
		provider: 'gmail',
		category: 'gmail_tls_required',
		enhancedCode: '4.7.29',
		responsePattern: /(?:^|\s)4\.7\.29(?:\s|$)/,
		delayMs: 45 * 60_000,
		annotation:
			'Gmail reported an unencrypted delivery attempt; its provider profile requires TLS.',
	},
	// SPF, DKIM, DMARC and From: alignment. Gmail words the temporary ones as "rate
	// limited", but slowing down does not lift them.
	{
		provider: 'gmail',
		category: 'policy_rejected',
		enhancedCode: new RegExp(`^${GMAIL_AUTH_CODE}$`),
		responsePattern: new RegExp(String.raw`(?:^|\s)${GMAIL_AUTH_CODE}(?:\s|$)`),
		delayMs: 60 * 60_000,
		annotation:
			'Gmail refused the message because the sending domain is not authenticated; check SPF, DKIM and DMARC.',
	},
	// Both reputation replies carry the 4.7.0 that Gmail also gives for unrelated
	// refusals, so only the wording tells them apart.
	{
		provider: 'gmail',
		category: 'gmail_rate_limited',
		responsePattern: /very low reputation of the sending ip/,
		delayMs: 30 * 60_000,
		annotation:
			'Gmail is limiting this IP because of its very low reputation; the shared Gmail throttle bucket was tightened.',
	},
	{
		provider: 'gmail',
		category: 'policy_rejected',
		responsePattern: /very low reputation of the sending domain/,
		delayMs: 30 * 60_000,
		annotation:
			'Gmail blocked this message because of the very low reputation of the sending domain.',
	},
	{
		provider: 'yahoo',
		category: 'yahoo_ts03',
		responsePattern: /(?:^|[\s[(])ts03(?:[\s\])]|$)/i,
		delayMs: 30 * 60_000,
		annotation:
			'Yahoo temporarily deferred this sender (TS03); the Yahoo throttle bucket was tightened.',
	},
	{
		provider: 'yahoo',
		category: 'yahoo_tss04',
		responsePattern: /(?:^|[\s[(])tss04(?:[\s\])]|$)/i,
		delayMs: 60 * 60_000,
		annotation:
			'Yahoo imposed an extended sender deferral (TSS04); delivery will resume cautiously.',
	},
	// Every other TS code. Yahoo documents them as one group: complaints, unusual
	// traffic or poor IP reputation. They are worded like TSS04, so they wait as long.
	{
		provider: 'yahoo',
		category: 'rate_limited',
		responsePattern: /(?:^|[\s[(])tss?\d{2}(?:[\s\])]|$)/i,
		delayMs: 60 * 60_000,
		annotation:
			'Yahoo deferred this sender over complaints or unexpected volume (TS code); the Yahoo throttle bucket was tightened.',
	},
	{
		provider: 'microsoft',
		category: 'microsoft_resource_throttle',
		enhancedCode: '4.3.2',
		responsePattern: /(?:^|\s)4\.3\.2(?:\s|$)/,
		delayMs: 20 * 60_000,
		annotation:
			'Microsoft reported temporary system throttling (4.3.2); the Microsoft bucket was slowed.',
	},
	{
		provider: 'microsoft',
		category: 'policy_rejected',
		enhancedCode: new RegExp(`^${MICROSOFT_BAN_CODE}$`),
		responsePattern: new RegExp(
			String.raw`(?:^|\s)${MICROSOFT_BAN_CODE}(?:\s|$)|on our block list|\(s31[45]0\)|(?:^|\s)(?:sc-00[1-4]|dy-00[12]|ou-00[12])(?=[\s:(]|$)`
		),
		delayMs: 30 * 60_000,
		annotation:
			'Microsoft blocks this sending IP or its network; check the IP and request delisting from Microsoft.',
	},
	// "Server busy" is how this throttle is worded. It is about our IP, not their load.
	{
		provider: 'microsoft',
		category: 'rate_limited',
		enhancedCode: new RegExp(`^${MICROSOFT_THROTTLE_CODE}$`),
		responsePattern: new RegExp(
			String.raw`(?:^|\s)(?:${MICROSOFT_THROTTLE_CODE}|rp-00[1-3])(?=[\s:(]|$)`
		),
		delayMs: 30 * 60_000,
		annotation:
			'Microsoft is limiting this IP because of its reputation or a change in volume; the Microsoft bucket was slowed.',
	},
];

// Greylisting patterns — ISPs asking us to try again later
const GREYLIST_PATTERNS =
	/greylist|graylist|try again later|please try again|try again in \d+ (second|minute)|temporarily deferred|temporarily rejected|not yet authorized|come back later/i;

/** A reply that names greylisting means it, whatever else it mentions. */
const NAMED_GREYLIST_PATTERN = /gr[ea]ylist/;

// A verdict on our IP or domain, whether or not the reply also asks us to try
// again later. Bare "blocked" and "spam" are left out: receivers use them about
// one mailbox and in the host names of their filters.
const SENDER_BLOCK_PATTERNS = new RegExp(
	String.raw`${SENDER_LISTED_PATTERNS.source}|unsolicited|\breputation\b`,
	'i'
);

// What a temporary reply can say about our setup that a short wait does not
// change. The rest of the policy wording is left out here: "sender rejected, try
// again later" is also how a receiver greylists.
const SETUP_FAULT_PATTERNS =
	/\breverse dns\b|\brdns\b|\bno ptr\b|\bptr (?:resource )?record|\b(?:spf|dkim|dmarc) (?:(?:check|validation|verification|authentication) )?fail|\breject(?:ed)? due to policy (?:restrictions|violations)/;

/** The receiver could not finish its check, so the reply is no verdict yet. */
const UNFINISHED_CHECK_PATTERNS = /\btemporary\b|\btemperror\b|\btime(?:d )?out\b|\blookup\b/;

// Rate limiting patterns — too many connections or messages
const RATE_LIMIT_PATTERNS =
	/too many connections|too many (simultaneous|concurrent)|rate limit|too many (messages|recipients|emails)|connection rate|throttl|too fast|slow down|exceeded.*limit|limit exceeded|too many session|message rate|sending rate|over quota.*connection/i;

// Content rejection patterns — message flagged as spam/phishing
const CONTENT_REJECT_PATTERNS =
	/spam|phishing|malware|virus|blocked.*content|content.*rejected|message.*rejected.*policy|banned.*content|url.*blacklist|url.*blocklist|dnsbl.*listed|rbl.*listed|spamhaus|barracuda/i;

// Policy rejection patterns — sender not authorized (SPF/DMARC/DKIM fail). The
// last alternatives are how United Internet (GMX, WEB.DE, mail.com, IONOS) words
// it: it sends no enhanced codes, and its 550s open with the same "mailbox
// unavailable" line as an unknown user.
const POLICY_REJECT_PATTERNS =
	/spf.*fail|dmarc.*fail|dkim.*fail|not authorized|authentication.*required|sender.*verify|sender.*rejected|domain.*not.*allowed|from.*not.*permitted|reverse dns|rdns|ptr.*record|no ptr|helo.*rejected|ehlo.*rejected|reject due to policy restrictions|rejected due to policy violations|ip address is (?:block listed|blacklisted)|invalid dns mx or a\/aaaa resource record|sender address has null mx/i;

// A recipient that does not exist, in words. "Mailbox unavailable" is left out:
// it is RFC 5321's stock text for every 550, policy refusals included.
const RECIPIENT_UNKNOWN_PATTERNS =
	/(?:no such|unknown) (?:user|recipient|mailbox)|(?:user|recipient|mailbox|account) (?:is )?(?:unknown|not found|does not exist|doesn't exist)|no mailbox here by that name/i;

// Authentication patterns
const AUTH_PATTERNS =
	/authentication required|auth.*required|credentials.*required|starttls.*required|must.*authenticate|tls.*required/i;

// Mailbox full patterns (some ISPs return 4xx for this)
const MAILBOX_FULL_PATTERNS =
	/mailbox.*full|over.*quota|quota.*exceeded|insufficient.*storage|disk.*full|storage.*limit|no space/i;

/**
 * How much of a reply the patterns read. Several backtrack quadratically over one
 * long line, and a DSN quotes a remote reply of any length.
 */
const MAX_CLASSIFIED_LENGTH = 4096;

/**
 * Classify an SMTP error response for optimal retry behavior
 *
 * @param smtpCode - SMTP response code (4xx or 5xx)
 * @param response - Full SMTP response string
 * @param enhancedCode - Optional RFC 3464 enhanced status code (e.g., "4.7.1")
 */
export function classifySmtpResponse(
	smtpCode: number | undefined,
	response: string,
	enhancedCode?: string,
	providerKey: DestinationProviderKey = 'other'
): SmtpClassification {
	const text = response.slice(0, MAX_CLASSIFIED_LENGTH).toLowerCase();
	// smtp-client joins the lines of a reply with "\n", and receivers wrap in the
	// middle of a phrase. The patterns with ".*" stay on `text`, one line at a time.
	const unwrapped = text.replace(/\s+/g, ' ');
	const permanent = smtpCode !== undefined && smtpCode >= 500;
	const providerSignatures = PROVIDER_FEEDBACK.filter(
		(signature) => signature.provider === providerKey
	);
	// Prefer the separately parsed enhanced status code over tokens embedded in
	// free-form response text when a provider returns conflicting signals.
	const providerFeedback =
		providerSignatures.find((signature) => matchesCode(signature, enhancedCode)) ??
		providerSignatures.find((signature) => signature.responsePattern.test(unwrapped));
	if (providerFeedback) {
		// A provider that ends the message over our rate or reputation blocks us: a
		// throttle category would tell the ramp to slow down where it has to stop.
		if (permanent) {
			return SMTP_BLOCK_CATEGORIES.has(providerFeedback.category)
				? {
						...senderRefusal(providerFeedback.category, true),
						annotation: providerFeedback.annotation,
					}
				: senderRefusal('policy_rejected', true);
		}
		return {
			category: providerFeedback.category,
			retryable: true,
			suggestedDelayMs: providerFeedback.delayMs,
			countAsBounce: false,
			annotation: providerFeedback.annotation,
		};
	}

	// Check mailbox full first (can appear as 4xx or 5xx)
	if (MAILBOX_FULL_PATTERNS.test(text) || enhancedCode === '5.2.2' || enhancedCode === '4.2.2') {
		return {
			category: 'mailbox_full',
			retryable: true,
			suggestedDelayMs: 3600_000, // 1 hour
			countAsBounce: false,
		};
	}

	const asksToRetry = GREYLIST_PATTERNS.test(unwrapped);
	const namesGreylisting = NAMED_GREYLIST_PATTERN.test(unwrapped);
	const refusesSender =
		SENDER_BLOCK_PATTERNS.test(unwrapped) ||
		(permanent
			? POLICY_REJECT_PATTERNS.test(text)
			: SETUP_FAULT_PATTERNS.test(unwrapped) && !UNFINISHED_CHECK_PATTERNS.test(unwrapped));
	if (asksToRetry && !namesGreylisting && refusesSender) {
		return senderRefusal(
			CONTENT_REJECT_PATTERNS.test(text) ? 'content_rejected' : 'policy_rejected',
			permanent
		);
	}

	const isRateLimited = RATE_LIMIT_PATTERNS.test(asksToRetry ? unwrapped : text);
	if (asksToRetry) {
		const requested = extractGreylistDelay(unwrapped);
		// "Too many connections, try again later" asks us to slow down. Only a reply
		// about the message itself is greylisting, which wants an early retry.
		const isThrottle = isRateLimited && !namesGreylisting;
		return {
			category: isThrottle ? 'rate_limited' : 'greylisted',
			retryable: true,
			suggestedDelayMs: isThrottle
				? Math.max(requested.delayMs, RATE_LIMIT_DELAY_MS)
				: requested.delayMs,
			countAsBounce: false,
			...(requested.clampedFromMs === undefined
				? {}
				: { annotation: greylistClampAnnotation(requested.clampedFromMs) }),
		};
	}

	// Rate limiting: back off significantly
	if (isRateLimited) {
		return {
			category: 'rate_limited',
			retryable: true,
			suggestedDelayMs: RATE_LIMIT_DELAY_MS,
			countAsBounce: false,
		};
	}

	// Authentication required (check BEFORE policy rejection, since both share "authentication" keyword)
	if (AUTH_PATTERNS.test(text)) {
		return {
			category: 'auth_required',
			retryable: true,
			suggestedDelayMs: 600_000, // 10 minutes
			countAsBounce: false,
		};
	}

	// Content rejection. "No such user" outranks it, because the content words also
	// occur in the names of the filters that say so.
	const recipientUnknown = RECIPIENT_UNKNOWN_PATTERNS.test(unwrapped);
	if (!recipientUnknown && CONTENT_REJECT_PATTERNS.test(text)) {
		return senderRefusal('content_rejected', permanent);
	}

	// Policy rejection (SPF/DKIM/DMARC), or a block of our IP or domain
	if (POLICY_REJECT_PATTERNS.test(text) || SENDER_BLOCK_PATTERNS.test(unwrapped)) {
		return senderRefusal('policy_rejected', permanent);
	}

	// Fallback: use SMTP code class
	if (permanent) {
		return {
			category: 'unknown',
			retryable: false,
			suggestedDelayMs: 0,
			countAsBounce: true,
			...(recipientUnknown ? { recipientUnknown: true as const } : {}),
		};
	}

	if (smtpCode && smtpCode >= 400) {
		return {
			category: 'unknown',
			retryable: true,
			suggestedDelayMs: 30_000, // 30 seconds (default)
			countAsBounce: false,
		};
	}

	// Connection-level error (no SMTP code)
	return {
		category: 'network_error',
		retryable: true,
		suggestedDelayMs: 60_000, // 1 minute
		countAsBounce: false,
	};
}

function matchesCode(
	signature: ProviderFeedbackSignature,
	enhancedCode: string | undefined
): boolean {
	if (enhancedCode === undefined || signature.enhancedCode === undefined) return false;
	return typeof signature.enhancedCode === 'string'
		? signature.enhancedCode === enhancedCode
		: signature.enhancedCode.test(enhancedCode);
}

/**
 * The wait after a temporary refusal of our identity or content. A reputation or
 * blocklist verdict lasts hours, and asking again within minutes prolongs it, so
 * this starts at the 30 minutes RFC 5321 §4.5.4.1 asks for between attempts.
 * Repeated refusals of one message lift it to an hour (`retryEscalation.ts`).
 */
const SENDER_REFUSAL_DELAY_MS = 30 * 60_000;

/**
 * A refusal of our identity or content. The reply code alone decides whether it
 * is final: a 4xx asks for a retry, and its wording must not lose the message.
 */
function senderRefusal(category: SmtpFailureCategory, permanent: boolean): SmtpClassification {
	return {
		category,
		retryable: !permanent,
		suggestedDelayMs: permanent ? 0 : SENDER_REFUSAL_DELAY_MS,
		countAsBounce: permanent,
	};
}

/** The wait after a reply that asks us to slow down. */
const RATE_LIMIT_DELAY_MS = 15 * 60_000;

/** A greylist wait must be at least this long — the shipped floor. */
const MIN_GREYLIST_DELAY_MS = 30_000;

/** No specific interval in the response text. */
const DEFAULT_GREYLIST_DELAY_MS = 120_000;

/**
 * CEILING FOR A RETRY INTERVAL DICTATED BY REMOTE RESPONSE TEXT.
 *
 * `extractGreylistDelay` is the ONLY delay in this MTA whose value comes from a
 * stranger. Every other rung is ours: the provider signatures above top out at
 * 60 minutes, a spent daily warming cap defers by at most `MAX_CAP_DEFER_MS`
 * (also 60 minutes), and a pressure-lengthened rung is capped at
 * `maximumPressureRetryDelayMs` (4 hours). Only this one was parsed unbounded,
 * so `try again in 999999 minutes` bought a ~694-day defer — three things go
 * wrong at once, none of them recoverable:
 *
 *  1. The successor sits in GroupMQ's `:delayed` ZSET holding its payload for
 *     the whole interval, in a Redis running `noeviction` under a memory cap.
 *  2. Its defer-handoff receipt is written with a `GOVERNED_MTA_MAX_MESSAGE_AGE_MS`
 *     TTL, so any wake beyond four days finds the receipt gone and
 *     `promoteDeferredHandoff` throws — the message dead-letters with the
 *     Convex Send left `queued` and no terminal edge ever emitted.
 *  3. A digit run long enough to overflow to `Infinity` came back out of
 *     `pressureAdjustedDelayMs` as `0`: an immediate re-enqueue, i.e. the hot
 *     loop, not a long wait.
 *
 * One hour is the ceiling because it is the longest rung this MTA asks for
 * anywhere else, and because greylisting (RFC 6647) is a per-message challenge
 * measured in minutes — no real implementation asks for more. A clamped rung
 * can still be lengthened to the shipped 4-hour pressure ceiling, and at hourly
 * rungs a message still gets ~96 attempts inside its four-day lifetime.
 */
const MAX_GREYLIST_DELAY_MS = 60 * 60 * 1000;

interface GreylistDelay {
	delayMs: number;
	/** Set only when the remote asked for longer than the ceiling allows. */
	clampedFromMs?: number;
}

/** Apply the floor, then the ceiling, reporting whether the ceiling bit. */
function boundGreylistDelay(requestedMs: number): GreylistDelay {
	const floored = Math.max(requestedMs, MIN_GREYLIST_DELAY_MS);
	// Written as "inside the ceiling" rather than "over" it so a `NaN` or an
	// `Infinity` from an overlong digit run fails into the ceiling too.
	if (floored <= MAX_GREYLIST_DELAY_MS) return { delayMs: floored };
	return { delayMs: MAX_GREYLIST_DELAY_MS, clampedFromMs: requestedMs };
}

/**
 * Extract delay from greylisting messages that specify a wait time
 * e.g., "try again in 120 seconds" → 120000ms
 * Falls back to 2 minutes if no specific time found
 */
function extractGreylistDelay(text: string): GreylistDelay {
	const secondsMatch = text.match(/try again in (\d+) second/i);
	if (secondsMatch?.[1]) {
		return boundGreylistDelay(parseInt(secondsMatch[1], 10) * 1000);
	}

	const minutesMatch = text.match(/try again in (\d+) minute/i);
	if (minutesMatch?.[1]) {
		return boundGreylistDelay(parseInt(minutesMatch[1], 10) * 60 * 1000);
	}

	return { delayMs: DEFAULT_GREYLIST_DELAY_MS };
}

/** Name the clamp in the operator's own units, without leaking response text. */
function greylistClampAnnotation(requestedMs: number): string {
	const asked = Number.isFinite(requestedMs)
		? `${Math.round(requestedMs / 60_000)} minutes`
		: 'an interval too large to read';
	return `The receiver asked us to wait ${asked} before retrying; clamped to Owlat's ${MAX_GREYLIST_DELAY_MS / 60_000}-minute greylist ceiling.`;
}
