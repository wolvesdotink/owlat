/**
 * Typed configuration loaded from environment variables
 */

import { hostname } from 'os';
import { DEFAULT_CONTENT_MAX_SIZE_KB } from '@owlat/mta-protocol/contentScreening';
import { isOutboundTlsMode, OUTBOUND_TLS_MODES, type OutboundTlsMode } from '@owlat/shared';
import { parseGenericPtrSuffixes, parseUnverifiedFcrdnsOverride } from '@owlat/shared/fcrdns';
import { isKnownPlaceholderSecret } from '@owlat/shared/setupSecrets';
import { VERP_KEY_MIN_BYTES, normalizeVerpKey } from '@owlat/shared/verp';
import { resolveDmarcReportAddress } from '@owlat/shared/dmarcReportAddress';
import {
	readIntEnv,
	TCP_PORT_RANGE,
	TIMER_DELAY_MS_RANGE,
	type IntEnvOptions,
} from '@owlat/shared/nodeEnv';
import type { IpPoolConfig, DkimKeyConfig } from './types.js';
import { assertMtaSecretStrength, assertSharedSecretStrength } from './lib/mtaSecretStrength.js';
import { loadDaneConfig, type DaneMode } from './daneConfig.js';
import { parseDkimKeys } from './dkimKeysConfig.js';
import { assertValidEhloHostname } from './ehloConfig.js';
import {
	loadGovernedDeliveryConfig,
	type GovernedDeliveryConfig,
} from './governedDeliveryConfig.js';
import type { PoolCoordinationProtocol } from './smtp/poolGlobalCap.js';
import { loadOutboundIpConfig } from './outboundIpConfig.js';
import { loadBounceTlsMaterial } from './bounceTlsConfig.js';
import { parseDnsblResolver, type DnsblResolverTarget } from './intelligence/dnsblResolver.js';

// EHLO hostname validation + per-IP resolution live in ehloConfig.ts (to keep
// this module under the file-size gate); re-exported so existing importers are
// unaffected.
export { assertValidEhloHostname, resolveEhloForIp } from './ehloConfig.js';

export interface MtaConfig extends GovernedDeliveryConfig {
	/** HTTP server port */
	port: number;
	/** Inbound SMTP port for bounce processing */
	bouncePort: number;
	/** Redis connection URL */
	redisUrl: string;
	/** Shared secret for HTTP API authentication */
	apiKey: string;
	/**
	 * Secret that seals transport secrets at rest (DKIM private keys, relay
	 * credentials) via the MTA secret box. Boot-validated to be >= 32 bytes; the
	 * installer generates it. Distinct from MTA_API_KEY/MTA_WEBHOOK_SECRET.
	 */
	mtaSecret: string;
	/** EHLO hostname (must match rDNS PTR record); the per-IP map falls back to this */
	ehloHostname: string;
	/**
	 * Per-IP EHLO hostname overrides (sending IP → FQDN).
	 *
	 * In a multi-IP deployment each IP needs its own PTR record, so the EHLO
	 * name announced from a given bind IP must match *that* IP's reverse DNS for
	 * FCrDNS to pass. Keys are bind IPs, values are FQDNs. IPs not listed fall
	 * back to `ehloHostname`. Empty in single-IP deployments.
	 */
	ehloHostnames: Record<string, string>;
	/** Extra hostname suffixes treated as generic/provider-default PTRs. */
	genericPtrSuffixes: string[];
	/** Lab-only bypass for unverified FCrDNS. Never enable on an internet sender. */
	allowUnverifiedFcrdns: boolean;
	/** Explicit opt-in for native IPv6 source addresses in IP_POOLS_*. */
	ipv6Enabled: boolean;
	/** Lab/test-only: connect to non-public MX addresses (`MTA_ALLOW_PRIVATE_MX`). */
	allowPrivateMxTargets: boolean;
	/** Domain for VERP return-path addresses */
	returnPathDomain: string;
	/** Convex site URL for webhook callbacks */
	convexSiteUrl: string;
	/** Shared secret for Convex webhook authentication */
	webhookSecret: string;
	/**
	 * TLS-RPT (RFC 8460) reporting address published in `_smtp._tls` rua=.
	 * Inbound reports to it are routed to the TLS-RPT system webhook. Optional.
	 */
	tlsRptRua?: string;
	/**
	 * Address Owlat reads DMARC aggregate reports at (`MTA_DMARC_REPORT_ADDRESS`,
	 * default `dmarc-reports@<returnPathDomain>`, `off` to disable). Inbound mail
	 * to it is routed to the DMARC report system webhook.
	 */
	dmarcReportAddress?: string;
	/** IP pool configuration */
	ipPools: IpPoolConfig;
	/** Per-domain DKIM keys */
	dkimKeys: Record<string, DkimKeyConfig>;
	/** GroupMQ worker concurrency (parallel group processing) */
	workerConcurrency: number;
	/** Server ID for multi-instance deployments */
	serverId: string;
	/** SMTP connection pool settings */
	smtpPool: {
		maxPerHost: number;
		idleTimeoutMs: number;
		maxAgeMs: number;
		/** Max deliveries over a single reused socket before a clean QUIT+reconnect. */
		maxMessagesPerConnection: number;
	};
	/** Per-organization send rate limits */
	orgLimits: {
		defaultDailyLimit: number;
		defaultHourlyLimit: number;
	};
	/** SMTP submission port (587, STARTTLS) */
	submissionPort: number;
	/** Enable SMTP submission server */
	submissionEnabled: boolean;
	/** Implicit-TLS submission port (465, RFC 8314 §3.3 preferred transport) */
	submissionImplicitTlsPort: number;
	/** Enable the implicit-TLS (465) submission listener */
	submissionImplicitTlsEnabled: boolean;
	/** TLS cert for submission (PEM string) */
	submissionTlsCert?: string;
	/** TLS key for submission (PEM string) */
	submissionTlsKey?: string;
	/** Maximum concurrent connections per IP to the submission server */
	submissionMaxConnectionsPerIp: number;
	/** Maximum total concurrent connections to the submission server */
	submissionMaxClients: number;
	/** Failed AUTH attempts per IP within the window before further AUTH is throttled */
	submissionMaxAuthFailuresPerIp: number;
	/** Enable content pre-screening before delivery */
	contentScreeningEnabled: boolean;
	/** Maximum HTML content size in KB */
	contentMaxSizeKb: number;
	/** Max entries per daily delivery log Redis Stream */
	deliveryLogMaxLen: number;
	/** TTL in hours for delivery log streams */
	deliveryLogTtlHours: number;
	/** TLS cert for bounce SMTP server (PEM string, enables STARTTLS; see bounceTlsConfig.ts) */
	bounceServerTlsCert?: string;
	/** TLS key for bounce SMTP server (PEM string) */
	bounceServerTlsKey?: string;
	/**
	 * Files the bounce cert/key were read from, or (TLS_CERT_DIR) where they are
	 * expected to appear; watched and reloaded by bounce/tlsReload.ts. Set only
	 * for a file-sourced pair.
	 */
	bounceServerTlsPaths?: { cert: string; key: string };
	/** Why the watched bounce cert/key could not be loaded at boot (not published yet). */
	bounceServerTlsUnavailable?: string;
	/** Maximum concurrent connections per IP to bounce server */
	bounceMaxConnectionsPerIp: number;
	/** Maximum total concurrent connections to bounce server */
	bounceMaxClients: number;
	/** Enable tarpit (slowdown) for suspicious connections */
	bounceTarpitEnabled: boolean;
	/** Tarpit delay in ms for suspicious connections */
	bounceTarpitDelayMs: number;
	/** Idle timeout (ms) for the bounce listener's command + DATA phases (preserves smtp-server's 60 s socketTimeout). */
	bounceSocketTimeoutMs: number;
	/** Enable SPF validation for inbound email */
	inboundSpfEnabled: boolean;
	/** Enable DKIM verification (RFC 6376) for inbound email */
	inboundDkimEnabled: boolean;
	/** Enable DMARC evaluation (RFC 7489) for inbound email */
	inboundDmarcEnabled: boolean;
	/** Enable ARC chain verification (RFC 8617) for inbound email (Sealed Mail A5) */
	inboundArcEnabled: boolean;
	/** ClamAV daemon the attachment scan route connects to (`CLAMAV_HOST`/`CLAMAV_PORT`). */
	clamav: { host: string; port: number };
	/** Optional rspamd HTTP URL for content spam scoring */
	rspamdUrl?: string;
	/** Rspamd reject threshold (score above this rejects the email) */
	rspamdRejectThreshold: number;
	/** Google Postmaster OAuth client + user refresh token. Never exposed over HTTP. */
	googlePostmaster?: {
		clientId: string;
		clientSecret: string;
		refreshToken: string;
	};
	/** Optional Abusix Guardian Mail DNS namespace key (warning-only checks). */
	abusixDnsblApiKey?: string;
	/**
	 * Optional subscriber-specific Invaluement ivmSIP query zone, used by the
	 * pre-flight IP audit only. Absent means the feed is skipped, which is inert:
	 * it never blocks a send and never surfaces as a setup warning.
	 */
	invaluementDnsblZone?: string;
	/**
	 * Resolver for blocklist lookups only (`DNSBL_RESOLVER`). The shipped compose
	 * points it at the bundled `dns-resolver` service; unset means the system
	 * resolver. See intelligence/dnsblResolver.ts.
	 */
	dnsblResolver?: DnsblResolverTarget;
	/** Global max SMTP connections per MX host across all instances */
	smtpPoolGlobalMaxPerHost: number;
	/** Rolling-upgrade gate for the distributed pool accounting protocol. */
	smtpPoolCoordinationProtocol?: PoolCoordinationProtocol;
	/**
	 * Global outbound TLS posture for direct-MX delivery (RFC 7435/8461/9325).
	 * `opportunistic` (default) is byte-identical to the historic behaviour:
	 * encrypt when STARTTLS is offered, never fail delivery on a missing or
	 * unverifiable certificate. `require` mandates the STARTTLS upgrade;
	 * `require-verified` additionally verifies the certificate (can bounce mail
	 * to receivers with broken TLS). Per-domain overrides live in Redis.
	 *
	 * `loadConfig` always populates this; optional only so partial test-double
	 * configs and `as MtaConfig` casts need not restate it (read sites fall back
	 * to `opportunistic`, the historic default).
	 */
	outboundTlsMode?: OutboundTlsMode;
	/**
	 * DANE (RFC 7672) at send time: `off` (no TLSA lookups, historic path),
	 * `report` (evaluate each MX's DNSSEC-authenticated TLSA and emit the TLS-RPT
	 * result but never require TLS or bounce — observability only), or `enforce`
	 * (also authenticate the MX cert against the RRset, a require-TLS floor that
	 * supersedes MTA-STS and defers a mismatch). Default `off`: operators opt in
	 * before any TLSA lookup. Inert in every mode without a resolver URL.
	 * Optional only for test doubles; read sites treat an absent value as `off`.
	 */
	daneMode?: DaneMode;
	/**
	 * DoH resolver URL used for DANE TLSA lookups (RFC 8484 JSON). Needed for
	 * `report`/`enforce` to run; when absent DANE is inert in every mode. The AD
	 * (DNSSEC Authenticated Data) bit is trusted, so this MUST be a validating
	 * resolver — a local validating resolver is the recommended production setup.
	 */
	daneResolverUrl?: string;
}

/**
 * Refuse to boot the submission listener without TLS material.
 *
 * RFC 8314 §3.3 + RFC 4954 §4: the submission listener must require an
 * encrypted channel before AUTH so credentials are never offered over
 * plaintext. With no cert/key the server would either run without STARTTLS
 * (plaintext AUTH) or come up broken; either way it is unsafe to start
 * silently — fail fast at config load instead.
 *
 * @throws Error when SUBMISSION_ENABLED is true but cert and/or key are absent.
 */
export function assertSubmissionTlsConfigured(
	cert: string | undefined,
	key: string | undefined
): void {
	const missing: string[] = [];
	if (!cert) missing.push('SUBMISSION_TLS_CERT');
	if (!key) missing.push('SUBMISSION_TLS_KEY');
	if (missing.length > 0) {
		throw new Error(
			`SUBMISSION_ENABLED=true requires TLS material — missing ${missing.join(' and ')}. ` +
				'Refusing to start an insecure submission listener (RFC 8314 §3.3).'
		);
	}
}

// Re-export the shared startup profiles so existing MTA importers remain
// compatible while docs and tooling use the public package boundary.
export { DESTINATION_PROVIDER_PROFILES } from '@owlat/shared/deliverabilityPolicy';

// The base warming schedule (day → daily cap) now lives in @owlat/shared so the
// MTA and the Convex warming dashboard share one source instead of forked
// copies that drifted. Re-exported for existing importers (intelligence/warming).
export { BASE_WARMING_SCHEDULE } from '@owlat/shared/warming';

type IntRange = Omit<IntEnvOptions, 'default'>;
const AT_LEAST_ONE: IntRange = { min: 1 };
/** 0 already means "admit without delay" here, so it stays accepted. */
const TARPIT_DELAY_MS_RANGE: IntRange = { ...TIMER_DELAY_MS_RANGE, min: 0 };

/**
 * Two secrets are resolved lazily, on demand, rather than taken from the loaded
 * config: the VERP/CFBL signing key when a signer is called without one, and
 * MTA_SECRET when the secret box is used before `initMtaSecretBox` bound it
 * (unit tests). `loadConfig` validates both at boot; these return the raw value.
 */
export function readBounceVerpKeyEnv(): string | undefined {
	return process.env['BOUNCE_VERP_KEY'];
}

export function readMtaSecretEnv(): string | undefined {
	return process.env['MTA_SECRET'];
}

/**
 * Load and validate configuration from environment variables
 */
export function loadConfig(): MtaConfig {
	const requiredEnv = (key: string): string => {
		const value = process.env[key];
		if (!value) throw new Error(`Missing required environment variable: ${key}`);
		return value;
	};

	const optionalEnv = (key: string, defaultValue: string): string => {
		return process.env[key] ?? defaultValue;
	};
	// Numeric limits go through readIntEnv: a typo stops the boot instead of
	// becoming NaN, which silently disables a connection cap. Counts and caps
	// default to a floor of 1.
	const intEnv = (key: string, fallback: number, range: IntRange = AT_LEAST_ONE): number =>
		readIntEnv(process.env, key, { default: fallback, ...range });
	const googlePostmasterValues = [
		process.env['GOOGLE_POSTMASTER_CLIENT_ID']?.trim(),
		process.env['GOOGLE_POSTMASTER_CLIENT_SECRET']?.trim(),
		process.env['GOOGLE_POSTMASTER_REFRESH_TOKEN']?.trim(),
	] as const;
	const googlePostmasterConfigured = googlePostmasterValues.some(Boolean);
	if (googlePostmasterConfigured && !googlePostmasterValues.every(Boolean)) {
		throw new Error(
			'GOOGLE_POSTMASTER_CLIENT_ID, GOOGLE_POSTMASTER_CLIENT_SECRET, and GOOGLE_POSTMASTER_REFRESH_TOKEN must be set together'
		);
	}
	const abusixDnsblApiKey = process.env['ABUSIX_DNSBL_API_KEY']?.trim();
	if (
		abusixDnsblApiKey &&
		!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{30}[a-zA-Z0-9])$/.test(abusixDnsblApiKey)
	) {
		throw new Error('ABUSIX_DNSBL_API_KEY must be a 32-character DNS-label key');
	}
	const invaluementDnsblZone = process.env['INVALUEMENT_DNSBL_ZONE']?.trim().toLowerCase();
	if (
		invaluementDnsblZone &&
		!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(invaluementDnsblZone)
	) {
		throw new Error('INVALUEMENT_DNSBL_ZONE must be a DNS hostname');
	}
	const poolCoordinationProtocol = optionalEnv('SMTP_POOL_COORDINATION_PROTOCOL', 'legacy-v0');
	if (poolCoordinationProtocol !== 'legacy-v0' && poolCoordinationProtocol !== 'leases-v1') {
		throw new Error('SMTP_POOL_COORDINATION_PROTOCOL must be legacy-v0 or leases-v1');
	}

	const outboundIp = loadOutboundIpConfig(requiredEnv, process.env);
	const bounceTls = loadBounceTlsMaterial(process.env);

	// MTA_SECRET seals DKIM keys + relay credentials at rest. Fail the boot fast
	// if it is absent or too weak rather than sealing under a guessable key.
	const mtaSecret = requiredEnv('MTA_SECRET');
	assertMtaSecretStrength(mtaSecret);
	// Validate the key the SIGNERS will actually use: `normalizeVerpKey` trims it
	// on both sides of the wire, so a whitespace-padded value must not be able to
	// clear the 32-byte floor here and then be rejected — or, worse, silently
	// disagree with Convex's copy — at signing time.
	// A whitespace-only value CLEARS `requiredEnv` (it is present) and then
	// normalises away entirely. Say that, rather than reporting it as a
	// too-short key and sending the operator to count bytes in an empty string.
	const bounceVerpKey = normalizeVerpKey(requiredEnv('BOUNCE_VERP_KEY'));
	if (!bounceVerpKey) {
		throw new Error('BOUNCE_VERP_KEY must not be blank or whitespace-only');
	}
	if (isKnownPlaceholderSecret(bounceVerpKey)) {
		throw new Error('BOUNCE_VERP_KEY must be a generated secret, not a placeholder');
	}
	if (Buffer.byteLength(bounceVerpKey, 'utf8') < VERP_KEY_MIN_BYTES) {
		throw new Error(`BOUNCE_VERP_KEY must be at least ${VERP_KEY_MIN_BYTES} bytes`);
	}

	// EHLO hostname must be a real FQDN that can match a PTR record.
	const ehloHostname = requiredEnv('EHLO_HOSTNAME');
	assertValidEhloHostname(ehloHostname, 'EHLO_HOSTNAME');

	const genericPtrSuffixes = parseGenericPtrSuffixes(process.env['MTA_GENERIC_PTR_SUFFIXES']);
	const allowUnverifiedFcrdns = parseUnverifiedFcrdnsOverride(
		process.env['MTA_ALLOW_UNVERIFIED_FCRDNS']
	);

	const dkimKeys = parseDkimKeys(process.env['DKIM_KEYS']);

	// Refuse to boot an insecure submission listener: when submission is enabled
	// the cert/key MUST be present so STARTTLS can be required before AUTH
	// (RFC 8314 §3.3). Otherwise the listener would advertise AUTH over plaintext
	// and credentials would be brute-forceable in the clear. Fail fast here
	// rather than starting a broken-but-not-plaintext listener (index.ts).
	const submissionEnabled = optionalEnv('SUBMISSION_ENABLED', 'false') === 'true';
	// Implicit TLS (465) reuses the same submission cert/key — it is the RFC 8314
	// §3.3-preferred transport, so a deployment may enable it alongside (or
	// instead of) the 587 STARTTLS listener.
	const submissionImplicitTlsEnabled =
		optionalEnv('SUBMISSION_IMPLICIT_TLS_ENABLED', 'false') === 'true';
	const submissionTlsCert = process.env['SUBMISSION_TLS_CERT'];
	const submissionTlsKey = process.env['SUBMISSION_TLS_KEY'];
	if (submissionEnabled || submissionImplicitTlsEnabled) {
		assertSubmissionTlsConfigured(submissionTlsCert, submissionTlsKey);
	}

	// Global outbound TLS posture. Defaults to `opportunistic` (historic
	// behaviour). Reject an unknown value at boot rather than silently falling
	// back — a typo like `require_verified` must not degrade to opportunistic.
	const outboundTlsModeRaw = optionalEnv('OUTBOUND_TLS_MODE', 'opportunistic');
	if (!isOutboundTlsMode(outboundTlsModeRaw)) {
		throw new Error(
			`OUTBOUND_TLS_MODE must be one of: ${OUTBOUND_TLS_MODES.join(', ')} — got ${JSON.stringify(outboundTlsModeRaw)}`
		);
	}
	const outboundTlsMode: OutboundTlsMode = outboundTlsModeRaw;

	// DANE (RFC 7672) at send time — `off` by default (operators opt in to
	// TLSA lookups). Parsing and validation (mode enum, https-only
	// channel, inert-without-resolver) lives in daneConfig.ts to keep this module
	// under the file-size gate.
	const { daneMode, daneResolverUrl } = loadDaneConfig(optionalEnv);
	const governedDelivery = loadGovernedDeliveryConfig(optionalEnv);
	const returnPathDomain = requiredEnv('RETURN_PATH_DOMAIN');
	const apiKey = requiredEnv('MTA_API_KEY');
	const webhookSecret = requiredEnv('MTA_WEBHOOK_SECRET');
	const isProduction = process.env['NODE_ENV'] === 'production';
	assertSharedSecretStrength('MTA_API_KEY', apiKey, isProduction);
	assertSharedSecretStrength('MTA_WEBHOOK_SECRET', webhookSecret, isProduction);

	return {
		...governedDelivery,
		port: intEnv('PORT', 3100, TCP_PORT_RANGE),
		bouncePort: intEnv('BOUNCE_PORT', 25, TCP_PORT_RANGE),
		redisUrl: optionalEnv('REDIS_URL', 'redis://localhost:6379'),
		apiKey,
		mtaSecret,
		ehloHostname,
		ehloHostnames: outboundIp.ehloHostnames,
		genericPtrSuffixes,
		allowUnverifiedFcrdns,
		ipv6Enabled: outboundIp.ipv6Enabled,
		allowPrivateMxTargets: outboundIp.allowPrivateMxTargets,
		returnPathDomain,
		convexSiteUrl: requiredEnv('CONVEX_SITE_URL'),
		webhookSecret,
		// TLS-RPT (RFC 8460) reporting address we publish in `_smtp._tls` rua=.
		// When set (mailto: URI or bare address), inbound reports to it are
		// caught by the TLS-RPT system route and forwarded to Convex. Optional —
		// omitted when the operator does not collect TLS reports.
		tlsRptRua: process.env['MTA_TLSRPT_RUA'],
		// DMARC aggregate reports (RFC 7489 §7.1) — same resolver as Convex, so the
		// `rua=` it publishes names the address this route catches.
		dmarcReportAddress:
			resolveDmarcReportAddress(process.env['MTA_DMARC_REPORT_ADDRESS'], returnPathDomain) ??
			undefined,
		ipPools: outboundIp.ipPools,
		dkimKeys,
		workerConcurrency: intEnv('WORKER_CONCURRENCY', 50),
		serverId: optionalEnv('MTA_SERVER_ID', hostname()),
		smtpPool: {
			maxPerHost: intEnv('SMTP_POOL_MAX_PER_HOST', 3),
			idleTimeoutMs: intEnv('SMTP_POOL_IDLE_TIMEOUT_MS', 30_000),
			maxAgeMs: intEnv('SMTP_POOL_MAX_AGE_MS', 300_000),
			maxMessagesPerConnection: intEnv('SMTP_POOL_MAX_MESSAGES_PER_CONNECTION', 100),
		},
		orgLimits: {
			defaultDailyLimit: intEnv('ORG_DEFAULT_DAILY_LIMIT', 50_000),
			defaultHourlyLimit: intEnv('ORG_DEFAULT_HOURLY_LIMIT', 5_000),
		},
		submissionPort: intEnv('SUBMISSION_PORT', 587, TCP_PORT_RANGE),
		submissionEnabled,
		submissionImplicitTlsPort: intEnv('SUBMISSION_IMPLICIT_TLS_PORT', 465, TCP_PORT_RANGE),
		submissionImplicitTlsEnabled,
		submissionTlsCert,
		submissionTlsKey,
		submissionMaxConnectionsPerIp: intEnv('SUBMISSION_MAX_CONNECTIONS_PER_IP', 10),
		submissionMaxClients: intEnv('SUBMISSION_MAX_CLIENTS', 200),
		submissionMaxAuthFailuresPerIp: intEnv('SUBMISSION_MAX_AUTH_FAILURES_PER_IP', 10),
		contentScreeningEnabled: optionalEnv('CONTENT_SCREENING_ENABLED', 'true') === 'true',
		contentMaxSizeKb: intEnv('CONTENT_MAX_SIZE_KB', DEFAULT_CONTENT_MAX_SIZE_KB),
		deliveryLogMaxLen: intEnv('DELIVERY_LOG_MAX_LEN', 100_000),
		deliveryLogTtlHours: intEnv('DELIVERY_LOG_TTL_HOURS', 72),
		...(bounceTls.cert ? { bounceServerTlsCert: bounceTls.cert } : {}),
		...(bounceTls.key ? { bounceServerTlsKey: bounceTls.key } : {}),
		...(bounceTls.paths ? { bounceServerTlsPaths: bounceTls.paths } : {}),
		...(bounceTls.unavailable ? { bounceServerTlsUnavailable: bounceTls.unavailable } : {}),
		bounceMaxConnectionsPerIp: intEnv('BOUNCE_MAX_CONNECTIONS_PER_IP', 10),
		bounceMaxClients: intEnv('BOUNCE_MAX_CLIENTS', 200),
		bounceTarpitEnabled: optionalEnv('BOUNCE_TARPIT_ENABLED', 'true') === 'true',
		bounceTarpitDelayMs: intEnv('BOUNCE_TARPIT_DELAY_MS', 5_000, TARPIT_DELAY_MS_RANGE),
		bounceSocketTimeoutMs: intEnv('BOUNCE_SOCKET_TIMEOUT_MS', 60_000, TIMER_DELAY_MS_RANGE),
		inboundSpfEnabled: optionalEnv('INBOUND_SPF_ENABLED', 'true') === 'true',
		inboundDkimEnabled: optionalEnv('INBOUND_DKIM_ENABLED', 'true') === 'true',
		inboundDmarcEnabled: optionalEnv('INBOUND_DMARC_ENABLED', 'true') === 'true',
		inboundArcEnabled: optionalEnv('INBOUND_ARC_ENABLED', 'true') === 'true',
		clamav: {
			host: optionalEnv('CLAMAV_HOST', 'clamav'),
			port: intEnv('CLAMAV_PORT', 3310, TCP_PORT_RANGE),
		},
		rspamdUrl: process.env['RSPAMD_URL'],
		rspamdRejectThreshold: parseFloat(optionalEnv('RSPAMD_REJECT_THRESHOLD', '15')),
		googlePostmaster: googlePostmasterConfigured
			? {
					clientId: googlePostmasterValues[0]!,
					clientSecret: googlePostmasterValues[1]!,
					refreshToken: googlePostmasterValues[2]!,
				}
			: undefined,
		abusixDnsblApiKey,
		invaluementDnsblZone,
		dnsblResolver: parseDnsblResolver(process.env['DNSBL_RESOLVER']),
		smtpPoolGlobalMaxPerHost: intEnv('SMTP_POOL_GLOBAL_MAX_PER_HOST', 10),
		smtpPoolCoordinationProtocol: poolCoordinationProtocol,
		outboundTlsMode,
		daneMode,
		daneResolverUrl,
	};
}
