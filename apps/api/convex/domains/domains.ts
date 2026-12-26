import { v } from 'convex/values';
import type { Infer } from 'convex/values';
import type { QueryCtx, MutationCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import type { Id, Doc } from '../_generated/dataModel';
import {
	getOrThrow,
	throwInvalidInput,
	throwAlreadyExists,
	throwNotFound,
	throwInvalidState,
} from '../_utils/errors';
import { authedQuery, authedMutation } from '../lib/authedFunctions';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { getOptional } from '../lib/env';
import { inUseCopy, refuseWhileCampaignNeeds } from '../campaigns/inUse';
import {
	externalReceivingProviderValidator,
	receivingModeValidator,
} from '../lib/convexValidators';
import { dmarcPolicyValidator } from './dmarc';
import { LIFECYCLE_USER_PUBLIC_MUTATION } from './lifecycle';
import { OWN_SENDING_DOMAIN_PROVIDER_KIND } from './providers';
import type {
	dnsRecordValidator,
	dnsRecordsValidator,
	verificationResultValidator,
	verificationResultsValidator,
} from '../lib/convexValidators';
import { emailDomain } from '@owlat/shared/spfAlignment';
import { extractDomainOrNull } from '@owlat/shared/address';

// Types derived from validators for DNS records
export type DnsRecord = Infer<typeof dnsRecordValidator>;
export type DnsRecords = Infer<typeof dnsRecordsValidator>;
export type VerificationResult = Infer<typeof verificationResultValidator>;
export type VerificationResults = Infer<typeof verificationResultsValidator>;

type DomainRow = Doc<'domains'>;

/**
 * Narrow a stored `domains` row's loosely-typed `dnsRecords` /
 * `verificationResults` JSON columns to their validator-derived shapes for the
 * read query.
 */
function serializeDomainRow(domain: DomainRow): DomainRow & {
	dnsRecords: DnsRecords;
	verificationResults: VerificationResults | undefined;
	canCarryEd25519Key: boolean;
} {
	return {
		...domain,
		dnsRecords: domain.dnsRecords as DnsRecords,
		verificationResults: domain.verificationResults as VerificationResults | undefined,
		// The optional Ed25519 DKIM key lives in the built-in MTA, so only its
		// domains offer one (`dkimEd25519.addKey` refuses the rest).
		canCarryEd25519Key: domain.providerType === OWN_SENDING_DOMAIN_PROVIDER_KIND,
	};
}

// `LIFECYCLE_USER_PUBLIC_MUTATION` is the canonical user-driven transition tag,
// exported from the lifecycle (which owns the `system:`-prefix protocol its
// reducer keys on).

// ─── Read queries ──────────────────────────────────────────────────────────

// Query: List all domains
// all-members: the send-test modal reads it for every role. The DNS records
// are the values published in public DNS; changing a domain needs
// organization:manage.
export const listByOrganization = authedQuery({
	args: {},
	handler: async (ctx) => {
		const domains = await ctx.db.query('domains').collect(); // bounded: verified sending domains (few per org)

		return domains.map(serializeDomainRow);
	},
});

/**
 * The TCP port other mail servers connect to when delivering inbound mail to
 * this deployment's MTA. 587/465 are SMTP *submission* (authenticated sending),
 * not inbound MX delivery, so they are intentionally excluded — the Receiving
 * panel is about receiving mail, not sending it.
 */
const INBOUND_SMTP_PORT = 25;

// Query: Deployment-level inbound mail config for the Settings → Domains
// "Receiving" panel. Returns the MTA's public EHLO/MX hostname (the target a
// domain must point its MX record at to receive mail through this deployment)
// and the inbound SMTP port. `mailHost` is null when EHLO_HOSTNAME is unset
// (a send-only install with no inbound MTA), so the UI can omit the guidance.
//
// Admin-gated (organization:manage): publishing MX / opening inbound ports is an
// operator task, mirroring the add/remove/verify domain gates on this page. The
// values themselves are non-secret (they become public DNS), but the read is
// kept admin-only for parity with the rest of the domain-management surface.
export const getInboundMailConfig = authedQuery({
	args: {},
	handler: async (ctx, _args, session) => {
		requirePermission(hasPermission(session.role, 'organization:manage'));
		const mailHost = getOptional('EHLO_HOSTNAME')?.trim() || null;
		return { mailHost, inboundPort: INBOUND_SMTP_PORT };
	},
});

// Query: Get verified domains (for email sending)
// all-members: the campaign sender picker and the add-account flow pick from
// it for every role; it returns only names and verification times.
export const listVerified = authedQuery({
	args: {},
	handler: async (ctx) => {
		const domains = await ctx.db
			.query('domains')
			.withIndex('by_status', (q) => q.eq('status', 'verified'))
			.collect(); // bounded: per-deployment verified domain set is small

		return domains.map((domain) => ({
			_id: domain._id,
			domain: domain.domain,
			verifiedAt: domain.verifiedAt,
		}));
	},
});

// ─── Write mutations — thin auth shells over the Sending domain lifecycle ──

// Mutation: Add a new domain. Delegates to the lifecycle's `create()`
// entry point, which inserts the row and fires `register_with_provider`.
//
// An optional `returnPathHost` is set ATOMICALLY with creation (F2 finding 1):
// the register-completion transition then carries the full DKIM/DMARC bundle +
// provider identity onto a domain whose return-path host is already stored,
// avoiding the create→setReturnPathHost race that could drop the bundle.
//
// `receivingMode` / `externalReceivingProvider` are forwarded for the same
// reason: `create` schedules the provider registration, so the mode must be on
// the row before that runs or the first generated record bundle is wrong for
// the domain. Both omitted ⇒ `'owlat'`, i.e. exactly the historic call.
export const create = authedMutation({
	args: {
		domain: v.string(),
		returnPathHost: v.optional(v.string()),
		receivingMode: v.optional(receivingModeValidator),
		externalReceivingProvider: v.optional(externalReceivingProviderValidator),
	},
	handler: async (ctx, args, session): Promise<Id<'domains'>> => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage sending domains'
		);
		const outcome = await ctx.runMutation(internal.domains.lifecycle.create, {
			domain: args.domain,
			userId: LIFECYCLE_USER_PUBLIC_MUTATION,
			...(args.returnPathHost !== undefined ? { returnPathHost: args.returnPathHost } : {}),
			...(args.receivingMode !== undefined ? { receivingMode: args.receivingMode } : {}),
			...(args.externalReceivingProvider !== undefined
				? { externalReceivingProvider: args.externalReceivingProvider }
				: {}),
		});
		if (!outcome.ok) {
			if (outcome.reason === 'invalid_format') {
				throwInvalidInput('Invalid domain format. Please enter a valid domain name.');
			}
			if (outcome.reason === 'already_exists') {
				throwAlreadyExists('This domain has already been added.');
			}
			if (outcome.reason === 'invalid_return_path_host') {
				throwInvalidInput(
					'Invalid return-path host. Enter a valid DNS hostname, e.g. bounce.example.com.'
				);
			}
			if (outcome.reason === 'return_path_not_subdomain') {
				throwInvalidInput(
					'For an SES domain the return-path host must be a subdomain of the sending domain, e.g. bounce.example.com.'
				);
			}
			if (outcome.reason === 'return_path_unsupported') {
				throwInvalidInput('This domain does not support a custom return-path host.');
			}
		}
		// Narrowing: ok is true at this point.
		return (outcome as { ok: true; domainId: Id<'domains'> }).domainId;
	},
});

// Mutation: Remove a domain. Delegates to the lifecycle's `remove()` entry
// point, which clears the provider identity row, deletes the domain row,
// and schedules best-effort provider cleanup.
export const remove = authedMutation({
	args: {
		domainId: v.id('domains'),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage sending domains'
		);
		const domain = await getOrThrow(ctx, args.domainId, 'Domain');
		// A removed domain loses its signing key, so mail still going out from it
		// would leave unsigned or be refused by the provider.
		await refuseWhileCampaignNeeds(ctx, {
			needs: (campaign) => extractDomainOrNull(campaign.fromEmail ?? '') === domain.domain,
			reason: 'domain_in_use',
			copy: inUseCopy('domain', 'this domain'),
		});
		const outcome = await ctx.runMutation(internal.domains.lifecycle.remove, {
			domainId: args.domainId,
			userId: LIFECYCLE_USER_PUBLIC_MUTATION,
		});
		if (!outcome.ok && outcome.reason === 'domain_not_found') {
			throwNotFound('Domain');
		}
	},
});

// Mutation: Re-register domain with the provider. Delegates to the
// lifecycle's `transition({ to: 'registering' })`, which clears the previous
// identity and fires a fresh `register_with_provider`.
export const regenerateDnsRecords = authedMutation({
	args: {
		domainId: v.id('domains'),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage sending domains'
		);
		const outcome = await ctx.runMutation(internal.domains.lifecycle.transition, {
			domainId: args.domainId,
			input: { to: 'registering', at: Date.now() },
			userId: LIFECYCLE_USER_PUBLIC_MUTATION,
		});
		if (!outcome.ok) {
			if (outcome.reason === 'domain_not_found') throwNotFound('Domain');
			throwInvalidState(`Cannot regenerate: ${outcome.reason}`);
		}
	},
});

// Mutation: Set the domain's DMARC enforcement policy (none | quarantine |
// reject) plus the optional RFC 7489 §6.3 enforcement knobs — `subdomainPolicy`
// (sp=) and `pct` (staged-rollout percentage). Delegates to the lifecycle's
// `setDmarcPolicy`, which regenerates the `_dmarc` TXT record from the new
// settings and drops the stale DMARC verification result so the customer
// re-publishes + re-verifies that record.
export const setDmarcPolicy = authedMutation({
	args: {
		domainId: v.id('domains'),
		policy: dmarcPolicyValidator,
		subdomainPolicy: v.optional(dmarcPolicyValidator),
		pct: v.optional(v.number()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage sending domains'
		);
		if (args.pct !== undefined && (!Number.isInteger(args.pct) || args.pct < 0 || args.pct > 100)) {
			throwInvalidInput('DMARC pct must be an integer between 0 and 100');
		}
		const outcome = await ctx.runMutation(internal.domains.lifecycleDmarc.setDmarcPolicy, {
			domainId: args.domainId,
			policy: args.policy,
			subdomainPolicy: args.subdomainPolicy,
			pct: args.pct,
			userId: LIFECYCLE_USER_PUBLIC_MUTATION,
		});
		if (!outcome.ok) {
			if (outcome.reason === 'domain_not_found') throwNotFound('Domain');
			if (outcome.reason === 'no_dmarc_record') {
				throwInvalidState('This domain has no DMARC record yet. Finish registration first.');
			}
		}
	},
});

// Mutation: Switch the domain between "Owlat receives mail for it" and "my
// existing provider keeps receiving it" (send-only). Delegates to the
// lifecycle's `setReceivingMode`, which rebuilds the apex SPF record, adds or
// drops `_smtp._tls`, and drops the domain back to `pending` when a published
// record actually moved — the operator has DNS to republish.
//
// `organization:manage`, the same gate as add / remove / setDmarcPolicy:
// changing where a domain's mail is received can take every inbound message
// away from the customer's real provider, which is as sharp as domain
// management gets.
export const setReceivingMode = authedMutation({
	args: {
		domainId: v.id('domains'),
		mode: receivingModeValidator,
		provider: v.optional(externalReceivingProviderValidator),
	},
	handler: async (ctx, args, session) => {
		// The floor's session, not a second resolution of it — see CONVENTIONS.md
		// ("The floor's session is threaded into the handler"). The neighbouring
		// mutations here predate the ratchet and are baselined.
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage sending domains'
		);
		const outcome = await ctx.runMutation(internal.domains.lifecycleReceiving.setReceivingMode, {
			domainId: args.domainId,
			mode: args.mode,
			provider: args.provider,
			userId: LIFECYCLE_USER_PUBLIC_MUTATION,
		});
		if (!outcome.ok) {
			if (outcome.reason === 'domain_not_found') throwNotFound('Domain');
			// The lifecycle REFUSES the write mid-registration: the registration
			// action read the row before this mutation ran, so a mode stored now
			// would never reach the bundle it is generating. The panel hides the
			// switch until registration settles, so this only closes the API hole —
			// but it has to say something an operator can act on.
			if (outcome.reason === 'registering') {
				throwInvalidState(
					'This domain is still being set up. Wait for setup to finish, then change who receives its mail.'
				);
			}
		}
	},
});

// Query: Get verification status for an email's domain (for UI warnings)
export interface EmailDomainVerificationStatus {
	domain: string;
	exists: boolean;
	verified: boolean;
	stale: boolean;
	lastVerifiedAt?: number;
	error?: string;
}

/**
 * Verify the sending domain of an email address. Shared between the public
 * query (`getEmailDomainVerificationStatus`) and any internal mutation that
 * needs the same gate without an indirection round-trip — notably the
 * **Transactional send intake (module)** (`convex/transactional/dispatch.ts`).
 */
export async function checkEmailDomainVerification(
	ctx: QueryCtx | MutationCtx,
	email: string
): Promise<EmailDomainVerificationStatus> {
	const domain = extractDomainOrNull(email);
	if (!domain) {
		return {
			domain: '',
			exists: false,
			verified: false,
			stale: false,
			error: `Invalid email address: ${email}`,
		};
	}

	const domainRecord = await ctx.db
		.query('domains')
		.withIndex('by_domain', (q) => q.eq('domain', domain))
		.first();

	if (!domainRecord) {
		return {
			domain,
			exists: false,
			verified: false,
			stale: false,
			error: `Domain "${domain}" is not registered. Please add it in Settings > Domains.`,
		};
	}

	if (domainRecord.status !== 'verified') {
		return {
			domain,
			exists: true,
			verified: false,
			stale: false,
			lastVerifiedAt: domainRecord.lastVerifiedAt,
			error: `Domain "${domain}" is not verified. Please verify DNS records in Settings > Domains.`,
		};
	}

	const maxAgeMs = 24 * 60 * 60 * 1000;
	const stale = !domainRecord.lastVerifiedAt || Date.now() - domainRecord.lastVerifiedAt > maxAgeMs;

	return {
		domain,
		exists: true,
		verified: true,
		stale,
		lastVerifiedAt: domainRecord.lastVerifiedAt,
	};
}

/**
 * Build a request-scoped memoizer for {@link checkEmailDomainVerification}.
 *
 * Domain verification depends only on the address's domain, and a From-picker
 * commonly lists many addresses on one org domain — so the same `domains` row
 * would otherwise be re-queried once per sender. The returned closure keys the
 * pending lookup by the address's domain, reading each `domains` row once per
 * request. Shared by the campaign-sender and send-as-identity picker queries.
 */
export function memoizedEmailDomainVerification(
	ctx: QueryCtx | MutationCtx
): (email: string) => Promise<EmailDomainVerificationStatus> {
	const byDomain = new Map<string, Promise<EmailDomainVerificationStatus>>();
	return (email: string) => {
		const domain = emailDomain(email);
		let pending = byDomain.get(domain);
		if (!pending) {
			pending = checkEmailDomainVerification(ctx, email);
			byDomain.set(domain, pending);
		}
		return pending;
	};
}

// all-members: answers whether a from-address's domain is verified, for the
// campaign sender picker and review step every role reaches.
export const getEmailDomainVerificationStatus = authedQuery({
	args: {
		email: v.string(),
	},
	handler: async (ctx, args): Promise<EmailDomainVerificationStatus> => {
		return await checkEmailDomainVerification(ctx, args.email);
	},
});
