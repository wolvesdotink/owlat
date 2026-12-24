import type { Id } from '@owlat/api/dataModel';
import type {
	DeliverabilityChecklistItem as CanonicalChecklistItem,
	DeliverabilityChecklistStatus,
	DeliverabilityGrade as CanonicalDeliverabilityGrade,
	DeliverabilitySeverity as CanonicalDeliverabilitySeverity,
	DeliverabilitySetupValue as CanonicalDeliverabilitySetupValue,
} from '@owlat/shared';
import type { LocalizedText } from '~/utils/localizedText';
import {
	CircleCheckIcon,
	CircleCloseIcon,
	CircleDashedIcon,
	CircleMinusIcon,
	CircleWarningIcon,
	ShieldWarningIcon,
	WavyCheckIcon,
	type IconComponent,
} from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

export type DeliverabilityGrade = CanonicalDeliverabilityGrade;
export type DeliverabilityItemStatus = DeliverabilityChecklistStatus;
export type DeliverabilitySeverity = CanonicalDeliverabilitySeverity;

export type DeliverabilitySetupValue = CanonicalDeliverabilitySetupValue;

export interface DeliverabilityInstructions {
	provider?: string;
	providerLabel?: string;
	summary?: string;
	steps: readonly string[];
	consoleHref?: string;
}

export type DeliverabilityScope =
	| { kind: 'deployment' }
	| { kind: 'domain'; domainId: Id<'domains'>; domain: string };

export interface DeliverabilityChecklistItem extends Omit<CanonicalChecklistItem, 'scope'> {
	scope: DeliverabilityScope;
	nextStep?: string;
	instructions?: DeliverabilityInstructions;
	setupValues?: DeliverabilitySetupValue[];
	verification?: {
		nextCheckAt?: number;
		attempt?: number;
	};
	lockedReason?: string;
}

/**
 * One group per severity, `ipv6` for the IPv6 checks once IPv6 is on, and
 * `not_applicable` for checks about a send path the deployment does not use.
 */
export type DeliverabilityGroupKey = DeliverabilitySeverity | 'ipv6' | 'not_applicable';

export interface DeliverabilityChecklistGroup {
	key: DeliverabilityGroupKey;
	label: string;
	description: string;
	items: DeliverabilityChecklistItem[];
}

export interface DeliverabilityRegressionAlert {
	id: Id<'deliverabilityRegressionAlerts'>;
	itemId: string;
	domainId?: Id<'domains'>;
	domain?: string;
	message: string;
	observedAt: number;
	acknowledgedAt: number | null;
	emailNotificationState: 'pending' | 'sent' | 'unavailable';
	/** Which channels carried the alert, and what each did with it. */
	channels: DeliverabilityAlertChannels;
}

export interface DeliverabilityAlertChannels {
	email: {
		state: 'pending' | 'sent' | 'unavailable';
		/**
		 * The alert is about the server its own email leaves through, so "sent"
		 * means that server accepted it, not that it arrived.
		 */
		isOnAffectedTransport: boolean;
	};
	/** People the in-app notice was written for; null before the notice ran. */
	inAppCount: number | null;
	push: { delivered: number; failed: number; held: number };
	/** The alert webhook deliveries; null before the announcement ran. */
	webhook: { delivered: number; failed: number; pending: number } | null;
}

/**
 * Sending on the instance stopped: not a regressed check, so it has no check to
 * open and nothing to acknowledge, but its channels are counted the same way.
 */
export interface DeliverabilitySendingHold {
	alertId: string;
	holdStatus: 'suspended' | 'banned';
	/** What it stops: marketing mail alone, or all mail; absent from an older backend. */
	holdScope?: 'marketing' | 'all';
	/** Set when the status or the scope changed while sending stayed stopped. */
	previousHoldStatus: 'suspended' | 'banned' | null;
	/** The reason recorded with the status, as stored. */
	reason: string;
	observedAt: number;
	channels: DeliverabilityAlertChannels;
}

export interface DeliverabilityAlertOperation {
	alertId: Id<'deliverabilityRegressionAlerts'>;
	kind: 'acknowledge' | 'resolve';
}

export type LoopbackMechanismStatus = 'pass' | 'fail' | 'unknown';

export interface DeliverabilityLoopbackResult {
	status: 'sending' | 'awaiting_inbound' | 'passed' | 'failed' | 'timed_out';
	startedAt: number;
	completedAt?: number;
	domain: string;
	spf?: LoopbackMechanismStatus;
	dkim?: LoopbackMechanismStatus;
	dkimSelector?: string;
	dmarc?: LoopbackMechanismStatus;
	tlsVersion?: string;
	sendingIp?: string;
	ptr?: string;
	detail?: string;
}

export interface DeliverabilityCenter {
	grade: DeliverabilityGrade;
	summary: string;
	/** Latest validator evidence time. Null means no live check has completed. */
	checkedAt: number | null;
	/** Read-model refresh time; never present this as a verification time. */
	statusRefreshedAt: number;
	alerts: DeliverabilityRegressionAlert[];
	/** The hold that stands, while sending is stopped; absent from an older backend. */
	sendingHold?: DeliverabilitySendingHold | null;
	nextItem: DeliverabilityChecklistItem | null;
	groups: DeliverabilityChecklistGroup[];
	/**
	 * Outbound IPv6 is on when the MTA reports an IPv6 address in its pools.
	 * While it is off the IPv6 checks are left out of `groups`, the grade and
	 * `nextItem`.
	 */
	ipv6: {
		enabled: boolean;
		addresses: string[];
	};
	/** Sending addresses Microsoft SNDS currently rates red or yellow. */
	sndsStandings: Array<{ ip: string; filterResult: 'red' | 'yellow'; periodStart: number }>;
	/** Sending addresses with spam-trap hits on their newest fresh SNDS day with any. */
	sndsTrapHits: Array<{ ip: string; trapHits: number; periodStart: number }>;
	loopback: {
		domains: Array<{
			id: Id<'domains'>;
			domain: string;
			eligible: boolean;
			blockedReason?: string;
			latest?: DeliverabilityLoopbackResult;
		}>;
	};
}

export interface DeliverabilityCounts {
	passing: number;
	attention: number;
	pending: number;
	total: number;
}

export const DELIVERABILITY_GRADE_PRESENTATION = {
	ready: {
		label: 'shared.deliverabilityCenter.grade.ready',
		icon: WavyCheckIcon,
		className: 'border-success/30 bg-success/10 text-success',
	},
	needs_attention: {
		label: 'shared.deliverabilityCenter.grade.needsAttention',
		icon: CircleWarningIcon,
		className: 'border-warning/30 bg-warning/10 text-warning',
	},
	at_risk: {
		label: 'shared.deliverabilityCenter.grade.atRisk',
		icon: ShieldWarningIcon,
		className: 'border-error/30 bg-error/10 text-error',
	},
} as const satisfies Record<
	DeliverabilityGrade,
	{ label: string; icon: IconComponent; className: string }
>;

export const DELIVERABILITY_STATUS_PRESENTATION = {
	pass: {
		label: 'shared.deliverabilityCenter.status.pass',
		icon: CircleCheckIcon,
		className: 'border-success/30 bg-success/10 text-success',
	},
	warn: {
		label: 'shared.deliverabilityCenter.status.warn',
		icon: CircleWarningIcon,
		className: 'border-warning/30 bg-warning/10 text-warning',
	},
	fail: {
		label: 'shared.deliverabilityCenter.status.fail',
		icon: CircleCloseIcon,
		className: 'border-error/30 bg-error/10 text-error',
	},
	'pending-dns': {
		label: 'shared.deliverabilityCenter.status.pendingDns',
		icon: SpinnerIcon,
		className: 'border-info/30 bg-info/10 text-info',
	},
} as const satisfies Record<
	DeliverabilityItemStatus,
	{ label: string; icon: IconComponent; className: string }
>;

/**
 * A check left out of the grade wears that reason instead of its status: a
 * mail server check on a relay-only deployment is not "Not working", and a
 * spam rate with no Postmaster data connected is not "Needs attention".
 */
export const DELIVERABILITY_NOT_GRADED_PRESENTATION = {
	own_mta_unused: {
		label: 'shared.deliverabilityCenter.status.notApplicable',
		icon: CircleMinusIcon,
		className: 'border-border-subtle bg-bg-surface text-text-tertiary',
	},
	marketing_off: {
		label: 'shared.deliverabilityCenter.status.notApplicable',
		icon: CircleMinusIcon,
		className: 'border-border-subtle bg-bg-surface text-text-tertiary',
	},
	not_measured: {
		label: 'shared.deliverabilityCenter.status.notMeasured',
		icon: CircleDashedIcon,
		className: 'border-border-subtle bg-bg-surface text-text-tertiary',
	},
} as const satisfies Record<
	NonNullable<DeliverabilityChecklistItem['notGraded']>,
	{ label: string; icon: IconComponent; className: string }
>;

export function deliverabilityItemPresentation(
	item: Pick<DeliverabilityChecklistItem, 'status' | 'notGraded'>
): { label: string; icon: IconComponent; className: string } {
	return item.notGraded
		? DELIVERABILITY_NOT_GRADED_PRESENTATION[item.notGraded]
		: DELIVERABILITY_STATUS_PRESENTATION[item.status];
}

/** Counts what grades; checks left out of the grade are not attention items. */
export function countDeliverabilityItems(
	groups: readonly DeliverabilityChecklistGroup[]
): DeliverabilityCounts {
	const items = groups.flatMap((group) => group.items).filter((item) => !item.notGraded);
	return items.reduce<DeliverabilityCounts>(
		(counts, item) => {
			counts.total += 1;
			if (item.status === 'pass') counts.passing += 1;
			else if (item.status === 'pending-dns') counts.pending += 1;
			else counts.attention += 1;
			return counts;
		},
		{ passing: 0, attention: 0, pending: 0, total: 0 }
	);
}

/** Stable UI identity for a checklist item; ids repeat once per sending domain. */
export function itemKey(scope: DeliverabilityScope, id: DeliverabilityChecklistItem['id']): string {
	return scope.kind === 'deployment' ? `deployment:${id}` : `domain:${scope.domainId}:${id}`;
}

export function findDeliverabilityItem(
	groups: readonly DeliverabilityChecklistGroup[],
	alert: Pick<DeliverabilityRegressionAlert, 'itemId' | 'domainId'>
): DeliverabilityChecklistItem | undefined {
	return groups
		.flatMap((group) => group.items)
		.find(
			(item) =>
				item.id === alert.itemId &&
				(alert.domainId
					? item.scope.kind === 'domain' && item.scope.domainId === alert.domainId
					: item.scope.kind === 'deployment')
		);
}

export function checklistItemDomId(item: DeliverabilityChecklistItem): string {
	return `deliverability-check:${itemKey(item.scope, item.id)}`;
}

export function formatVerificationAge(timestamp: number, now = Date.now()): LocalizedText {
	const elapsedMs = Math.max(0, now - timestamp);
	const minutes = Math.floor(elapsedMs / 60_000);
	if (minutes < 1) return 'shared.deliverabilityCenter.verificationAge.justNow';
	if (minutes < 60) {
		return { key: 'shared.deliverabilityCenter.verificationAge.minutes', params: { minutes } };
	}
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		return { key: 'shared.deliverabilityCenter.verificationAge.hours', params: { hours } };
	}
	const days = Math.floor(hours / 24);
	return { key: 'shared.deliverabilityCenter.verificationAge.days', params: { days } };
}

export function formatRecheckCountdown(nextCheckAt: number, now = Date.now()): string {
	const remainingSeconds = Math.max(0, Math.ceil((nextCheckAt - now) / 1_000));
	const minutes = Math.floor(remainingSeconds / 60);
	const seconds = remainingSeconds % 60;
	return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * The clipboard report — a diagnostic dump, not screen copy: ISO timestamps and
 * the stored status codes are printed verbatim, so its scaffolding stays in one
 * language the way a log does. The two values it borrows from the screen (the
 * grade and each item's status) are catalog keys now, so a caller that has a
 * translator hands it in; without one the report prints the key, which is the
 * loud failure rather than a silently mistranslated report.
 */
export function buildDeliverabilityReport(
	center: DeliverabilityCenter,
	translate: (value: LocalizedText) => string = (value) =>
		typeof value === 'string' ? value : value.key
): string {
	const lines = [
		'Owlat deliverability report',
		`Generated: ${new Date().toISOString()}`,
		`Overall: ${translate(DELIVERABILITY_GRADE_PRESENTATION[center.grade].label)}`,
		`Summary: ${center.summary}`,
		`Latest validator evidence: ${
			center.checkedAt ? new Date(center.checkedAt).toISOString() : 'No validator evidence yet'
		}`,
		`Status view refreshed: ${new Date(center.statusRefreshedAt).toISOString()}`,
		'',
	];

	if (center.alerts.length > 0) {
		lines.push('Active regressions');
		for (const alert of center.alerts) {
			lines.push(`- ${alert.itemId}${alert.domain ? ` (${alert.domain})` : ''}: ${alert.message}`);
			lines.push(`  Detected: ${new Date(alert.observedAt).toISOString()}`);
		}
		lines.push('');
	}

	for (const group of center.groups) {
		lines.push(group.label);
		for (const item of group.items) {
			const scope = item.scope.kind === 'domain' ? item.scope.domain : 'Deployment';
			lines.push(
				`- [${translate(deliverabilityItemPresentation(item).label)}] ${item.title} (${item.protocol}; ${scope})`
			);
			if (item.observed.length > 0) lines.push(`  Observed: ${item.observed.join(' · ')}`);
			if (item.failureReason) lines.push(`  Reason: ${item.failureReason}`);
			if (item.lastCheckedAt) {
				lines.push(`  Checked: ${new Date(item.lastCheckedAt).toISOString()}`);
			}
		}
		lines.push('');
	}

	const loopback = center.loopback.domains
		.flatMap((domain) => (domain.latest ? [domain.latest] : []))
		.sort((left, right) => right.startedAt - left.startedAt)[0];
	if (loopback) {
		lines.push('Loopback proof');
		lines.push(`- Status: ${loopback.status}`);
		lines.push(`- Domain: ${loopback.domain}`);
		if (loopback.spf) lines.push(`- SPF: ${loopback.spf}`);
		if (loopback.dkim) {
			lines.push(
				`- DKIM: ${loopback.dkim}${loopback.dkimSelector ? ` (${loopback.dkimSelector})` : ''}`
			);
		}
		if (loopback.dmarc) lines.push(`- DMARC: ${loopback.dmarc}`);
		if (loopback.tlsVersion) lines.push(`- TLS: ${loopback.tlsVersion}`);
		if (loopback.sendingIp) lines.push(`- Sending IP: ${loopback.sendingIp}`);
		if (loopback.ptr) lines.push(`- Observed PTR: ${loopback.ptr}`);
	}

	return lines.join('\n').trim();
}
