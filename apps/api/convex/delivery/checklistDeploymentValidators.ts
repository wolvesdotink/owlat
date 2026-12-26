'use node';

import { ADAPTIVE_WARMING_POLICY } from '@owlat/shared/warming';
import { serializeDeliverabilityObservation } from '@owlat/shared/deliverabilityDiagnostics';
import type { DeliverabilityCheckId } from '@owlat/shared/deliverabilityChecklist';
import { detectIpProvider } from './checklistProviderDetection';
import {
	isMtaHealthFresh,
	observePort25,
	observeSourceAddress,
	STALE_MTA_HEALTH,
} from './checklistSmtpProbe';
import { observeDnsbl } from './checklistDnsblObservation';
import { observeRelay } from './checklistRelayObservation';
import { checklistTraits } from './checklistTraits';
import { MTA_HEALTH_MAX_AGE_MS } from './mtaHealthFreshness';
import {
	checklistObservation,
	pendingDnsStatus,
	type ChecklistObservation,
	type ChecklistVerificationContext,
} from './checklistValidatorTypes';

/**
 * How old the MTA's stored identity verdicts (PTR, FCrDNS, source address, IPv6
 * SPF) may be before a check refuses to judge them. The MTA re-observes them on
 * an hourly sweep, so the window is that cadence plus a quarter-hour of slack; a
 * tighter window left these checks unverifiable for most of every hour. "Verify
 * now" asks the MTA for a fresh observation, so it does not wait on the sweep.
 */
export const OUTBOUND_IDENTITY_MAX_AGE_MS = 75 * 60_000;

/**
 * A ramp in progress is the intended state, not a finding: it passes while no
 * active address is halted (`plateau`) or on course for the MTA to step its
 * schedule back. The MTA decides that on the completed day and only from a
 * minimum sample; the rows hold the running day, so this is a warning ahead of
 * the verdict. `sentToday` counts attempts, refused and deferred ones included.
 */
function observeWarmup(
	warming: NonNullable<ChecklistVerificationContext['warming']>
): ChecklistObservation {
	const { deceleration, halt, minimumSampleAttempts } = ADAPTIVE_WARMING_POLICY;
	const warmingIps = warming.ips.filter((entry) => entry.active && entry.phase !== 'graduated');
	const halted =
		warming.phase === 'plateau' || warmingIps.some((entry) => entry.phase === 'plateau');
	const regressing = warmingIps.some(
		(entry) =>
			entry.sentToday >= minimumSampleAttempts &&
			(entry.bounceRate > deceleration.bounceRateExclusiveMin ||
				entry.deferralRate > deceleration.deferralRateExclusiveMin)
	);
	const progress = `${warming.totalSentToday}/${warming.totalDailyCap} sent today.`;
	return checklistObservation(
		'mta.warming',
		halted || regressing ? 'warn' : 'pass',
		halted
			? `Warm-up is halted: the daily limit cannot grow until ${halt.cleanDaysToResume} clean sending days have passed. ${progress}`
			: regressing
				? `Bounces or deferrals are too high today, so warm-up steps back tomorrow unless they drop. ${progress}`
				: warming.phase === 'graduated'
					? `Warm-up is complete. ${progress}`
					: `Warm-up is progressing normally. ${progress}`,
		[
			`phase=${warming.phase}`,
			...(regressing ? ['ramp=regressing'] : []),
			`synced-at=${warming.syncedAt}`,
		]
	);
}

function boundedIdentityField(value: string, maxLength: number): string {
	if (value.length <= maxLength) return value;
	const marker = `…[length=${value.length}]`;
	return `${value.slice(0, Math.max(0, maxLength - marker.length))}${marker}`;
}

function identityObservations(
	addresses: NonNullable<ChecklistVerificationContext['warming']>['ips'],
	providers: readonly (string | null)[] = []
): string[] {
	return addresses.slice(0, 20).map((entry, index) => {
		const identity = entry.fcrdns;
		return serializeDeliverabilityObservation({
			kind: 'outbound_identity',
			ip: boundedIdentityField(entry.ip, 64),
			provider: boundedIdentityField(providers[index] ?? 'unknown', 32),
			ptrNames: (identity?.ptrNames ?? [])
				.slice(0, 4)
				.map((name) => boundedIdentityField(name, 40)),
			ehlo: boundedIdentityField(identity?.ehlo ?? 'missing', 64),
			reason: boundedIdentityField(identity?.reason ?? 'none', 96),
			checkedAt: identity?.checkedAt ?? 'missing',
		});
	});
}

function identityMismatchDiagnostic(
	addresses: NonNullable<ChecklistVerificationContext['warming']>['ips'],
	fallback: string
): string {
	const mismatch = addresses.find((entry) => entry.fcrdns?.isForwardConfirmed !== true);
	if (!mismatch?.fcrdns) return fallback;
	return `${fallback} ${mismatch.ip}: PTR ${mismatch.fcrdns.ptrNames.slice(0, 4).join(', ') || 'missing'}; EHLO ${mismatch.fcrdns.ehlo}; reason ${mismatch.fcrdns.reason ?? 'forward confirmation mismatch'}; checked ${mismatch.fcrdns.checkedAt}.`.slice(
		0,
		2_048
	);
}

export async function observeDeploymentCheck(
	itemId: DeliverabilityCheckId,
	context: ChecklistVerificationContext,
	isFinalDnsRetry: boolean
): Promise<ChecklistObservation> {
	const ips = context.warming?.ips ?? [];
	const ipv4 = ips.filter((entry) => !entry.ip.includes(':'));
	const ipv6 = ips.filter((entry) => entry.ip.includes(':'));
	const traits = checklistTraits(itemId);
	const selectedAddresses =
		traits.addressFamily === 'ipv6' ? ipv6 : traits.addressFamily === 'ipv4' ? ipv4 : ips;
	const needsVpsProvider = traits.providerGuidance?.startsWith('vps_') === true;
	const detectedProviders = needsVpsProvider
		? await Promise.all(selectedAddresses.map((entry) => detectIpProvider(entry.ip)))
		: [];
	const commonProvider =
		detectedProviders.length > 0 &&
		detectedProviders[0] !== null &&
		detectedProviders.every((candidate) => candidate === detectedProviders[0])
			? detectedProviders[0]
			: null;
	const providerSummaryValues = needsVpsProvider
		? commonProvider
			? [`vps-provider=${commonProvider}`]
			: ['vps-provider=mixed-or-unknown']
		: [];
	const observedIps = selectedAddresses.map((entry) => `ip=${entry.ip}`);
	const now = Date.now();
	const warmingFresh = context.warming !== null && now - context.warming.syncedAt <= 10 * 60_000;
	const identityFresh =
		warmingFresh &&
		selectedAddresses.every(
			(entry) =>
				entry.fcrdns !== undefined && now - entry.fcrdns.checkedAt <= OUTBOUND_IDENTITY_MAX_AGE_MS
		);
	const mtaHealthFresh = isMtaHealthFresh(context, now);
	const staleIdentity = 'The MTA identity snapshot is missing or too old to verify this check.';
	const dnsblFresh =
		warmingFresh &&
		selectedAddresses.length > 0 &&
		selectedAddresses.every(
			(entry) => entry.dnsblCheckedAt !== undefined && now - entry.dnsblCheckedAt <= 30 * 60_000
		);

	switch (itemId) {
		case 'deployment.ptr': {
			const pass =
				identityFresh &&
				selectedAddresses.length > 0 &&
				selectedAddresses.every((entry) => entry.fcrdns?.isPtrPresent);
			return checklistObservation(
				'mta.fcrdns',
				pass ? 'pass' : identityFresh ? pendingDnsStatus(isFinalDnsRetry) : 'warn',
				pass
					? 'Every outbound IPv4 address has a PTR record.'
					: identityFresh
						? 'An outbound address has no PTR record.'
						: staleIdentity,
				[...providerSummaryValues, ...identityObservations(selectedAddresses, detectedProviders)]
			);
		}
		case 'deployment.fcrdns': {
			const pass =
				identityFresh &&
				selectedAddresses.length > 0 &&
				selectedAddresses.every((entry) => entry.fcrdns?.isForwardConfirmed);
			return checklistObservation(
				'mta.fcrdns',
				pass ? 'pass' : identityFresh ? pendingDnsStatus(isFinalDnsRetry) : 'warn',
				pass
					? 'Every PTR hostname resolves back to its sending address.'
					: identityFresh
						? identityMismatchDiagnostic(
								selectedAddresses,
								'Forward DNS does not resolve back to the sending address.'
							)
						: staleIdentity,
				[...providerSummaryValues, ...identityObservations(selectedAddresses, detectedProviders)]
			);
		}
		case 'deployment.ptr_nongeneric': {
			const pass =
				identityFresh &&
				selectedAddresses.length > 0 &&
				selectedAddresses.every((entry) => entry.fcrdns?.isGenericPtr === false);
			return checklistObservation(
				'mta.fcrdns-generic-patterns',
				pass ? 'pass' : 'warn',
				pass
					? 'No outbound PTR matches a provider-default pattern.'
					: identityFresh
						? "An outbound PTR is still the server host's default name. GMX and WEB.DE will probably refuse mail sent directly from that address."
						: staleIdentity,
				[...providerSummaryValues, ...identityObservations(selectedAddresses, detectedProviders)]
			);
		}
		case 'deployment.ehlo_ptr': {
			const pass =
				identityFresh &&
				selectedAddresses.length > 0 &&
				selectedAddresses.every((entry) => entry.fcrdns?.isEhloMatched);
			return checklistObservation(
				'mta.ehlo-ptr',
				pass ? 'pass' : identityFresh ? 'fail' : 'warn',
				pass
					? 'Every outbound EHLO matches its PTR.'
					: identityFresh
						? 'An outbound EHLO does not match its PTR.'
						: staleIdentity,
				identityObservations(selectedAddresses)
			);
		}
		case 'deployment.port25':
			return observePort25(
				context,
				selectedAddresses.map((entry) => entry.ip),
				now
			);
		case 'deployment.source_ip':
			return observeSourceAddress(context, now);
		case 'deployment.tls': {
			const tls = context.settings?.mtaHealth?.smtpTls;
			const tlsFresh =
				mtaHealthFresh && tls !== undefined && now - tls.checkedAt <= MTA_HEALTH_MAX_AGE_MS;
			return checklistObservation(
				'mta.smtp-tls-certificate',
				tlsFresh ? (tls?.status ?? 'fail') : 'warn',
				tlsFresh && tls
					? (tls.reason ?? 'The STARTTLS certificate is valid for the SMTP hostname.')
					: STALE_MTA_HEALTH,
				tls ? [`hostname=${tls.hostname}`, ...(tls.validTo ? [`valid-to=${tls.validTo}`] : [])] : []
			);
		}
		case 'deployment.dnsbl':
			return observeDnsbl(selectedAddresses, dnsblFresh);
		case 'deployment.warmup':
			return context.warming && warmingFresh
				? observeWarmup(context.warming)
				: checklistObservation('mta.warming', 'warn', 'No warming state has been synced yet.');
		case 'deployment.relay':
			return observeRelay(context, now);
		case 'deployment.ipv6_address':
			return checklistObservation(
				'mta.ipv6-pool',
				warmingFresh && ipv6.length > 0 ? 'pass' : 'warn',
				ipv6.length > 0
					? 'An IPv6 address is configured.'
					: warmingFresh
						? 'IPv6 remains disabled, which is a safe default.'
						: staleIdentity,
				ipv6.map((entry) => `ip=${entry.ip}`)
			);
		case 'deployment.ipv6_source': {
			const pass =
				warmingFresh &&
				ipv6.length > 0 &&
				ipv6.every(
					(entry) =>
						entry.sourceAddress?.verdict === 'pass' &&
						now - entry.sourceAddress.checkedAt <= OUTBOUND_IDENTITY_MAX_AGE_MS
				);
			return checklistObservation(
				'mta.ipv6-source-address',
				pass ? 'pass' : warmingFresh ? 'fail' : 'warn',
				pass
					? 'Every IPv6 source-address probe used the configured address.'
					: warmingFresh
						? 'IPv6 source binding is not verified.'
						: staleIdentity,
				observedIps
			);
		}
		case 'deployment.ipv6_ptr': {
			const pass =
				identityFresh && ipv6.length > 0 && ipv6.every((entry) => entry.fcrdns?.isPtrPresent);
			return checklistObservation(
				'mta.ipv6-fcrdns',
				pass ? 'pass' : identityFresh ? pendingDnsStatus(isFinalDnsRetry) : 'warn',
				pass
					? 'Every IPv6 sender has a PTR.'
					: identityFresh
						? 'An IPv6 sender has no PTR.'
						: staleIdentity,
				[...providerSummaryValues, ...identityObservations(selectedAddresses, detectedProviders)]
			);
		}
		case 'deployment.ipv6_aaaa': {
			const pass =
				identityFresh && ipv6.length > 0 && ipv6.every((entry) => entry.fcrdns?.isForwardConfirmed);
			return checklistObservation(
				'mta.ipv6-fcrdns',
				pass ? 'pass' : identityFresh ? pendingDnsStatus(isFinalDnsRetry) : 'warn',
				pass
					? 'Every IPv6 PTR hostname resolves back through AAAA.'
					: identityFresh
						? identityMismatchDiagnostic(
								selectedAddresses,
								'IPv6 AAAA forward confirmation failed.'
							)
						: staleIdentity,
				identityObservations(selectedAddresses)
			);
		}
		case 'deployment.ipv6_spf': {
			const pass =
				warmingFresh &&
				ipv6.length > 0 &&
				ipv6.every(
					(entry) =>
						entry.ipv6Spf?.verdict === 'pass' &&
						now - entry.ipv6Spf.checkedAt <= OUTBOUND_IDENTITY_MAX_AGE_MS
				);
			return checklistObservation(
				'mta.ipv6-spf',
				pass ? 'pass' : warmingFresh ? pendingDnsStatus(isFinalDnsRetry) : 'warn',
				pass
					? 'Every IPv6 address has an exact ip6 SPF mechanism.'
					: warmingFresh
						? 'Exact IPv6 SPF authorization is missing.'
						: staleIdentity,
				observedIps
			);
		}
		case 'deployment.ipv6_pool': {
			const pass =
				warmingFresh &&
				ipv6.length > 0 &&
				ipv6.every((entry) => entry.active && (entry.blockReasons?.length ?? 0) === 0);
			return checklistObservation(
				'mta.ipv6-pool-readiness',
				pass ? 'pass' : warmingFresh ? 'fail' : 'warn',
				pass
					? 'The IPv6 pool is active with no readiness block.'
					: warmingFresh
						? 'The IPv6 pool remains locked by a prerequisite.'
						: staleIdentity,
				observedIps
			);
		}
		default:
			return checklistObservation(
				'unsupported',
				'fail',
				'This deployment validator is not available.'
			);
	}
}
