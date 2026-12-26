import { CircleCheckIcon, CircleCloseIcon, ClockIcon, type IconComponent } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

/** DMARC enforcement policy. */
export type DmarcPolicy = 'none' | 'quarantine' | 'reject';

const DMARC_POLICY_RANK: Record<DmarcPolicy, number> = { none: 0, quarantine: 1, reject: 2 };

/**
 * The toast after a DMARC policy change, as a message key under
 * `dashboard.admin.delivery.domains.toasts`. It says which way the policy
 * moved: reject → quarantine is a lowering, and calling it a raise would tell
 * the operator the opposite of what happened to their mail.
 */
export function dmarcChangeToastKey(
	previous: DmarcPolicy,
	next: DmarcPolicy
): 'dmarcMonitorOnly' | 'dmarcRaised' | 'dmarcLowered' {
	if (next === 'none') return 'dmarcMonitorOnly';
	return DMARC_POLICY_RANK[next] < DMARC_POLICY_RANK[previous] ? 'dmarcLowered' : 'dmarcRaised';
}

// Status badge styling
export function getStatusBadgeClass(status: string): string {
	switch (status) {
		case 'verified':
			return 'bg-success/20 text-success border-success/30';
		case 'failed':
			return 'bg-error/20 text-error border-error/30';
		case 'registering':
			return 'bg-info/20 text-info border-info/30';
		default:
			return 'bg-warning/20 text-warning border-warning/30';
	}
}

// Status icons
const statusIcons: Record<string, IconComponent> = {
	verified: CircleCheckIcon,
	failed: CircleCloseIcon,
	pending: ClockIcon,
	registering: SpinnerIcon,
};

export function getStatusIcon(status: string): IconComponent {
	return statusIcons[status] || statusIcons['pending']!;
}

export type DnsRecord = {
	type?: 'TXT' | 'CNAME' | 'MX' | 'TLSA';
	host?: string;
	hostname?: string;
	value: string;
	priority?: number;
	usage?: number;
	selector?: number;
	matchingType?: number;
	/** DKIM only: the optional second key (Ed25519), which decides nothing. */
	optional?: boolean;
	/** DKIM only: a rotation's new key, which signs nothing until its record is published. */
	rotationPending?: boolean;
};

export type DnsRecordPanelRecord = {
	type: 'TXT' | 'CNAME' | 'MX' | 'TLSA';
	host: string;
	value: string;
	/**
	 * True when `host` is a fully-qualified absolute name rather than a name
	 * relative to the sending domain. Only the return-path record carries an
	 * absolute `hostname` (see the MTA provider: `hostname: returnPathDomain`);
	 * every other record uses a relative `host`. Threading this through preserves
	 * the host-vs-hostname distinction the panel needs to place a record in its
	 * zone, instead of re-guessing it from the string's shape.
	 */
	hostIsFqdn: boolean;
	/**
	 * MX preference. Verification enforces it EXACTLY (dnsVerification
	 * `verifyMxRecord`), so it must be shown — a user who publishes the MX at a
	 * different priority would otherwise fail forever with nothing on screen to
	 * explain why. Present only on MX records.
	 */
	priority?: number;
};

export type DomainDnsRecords = {
	spf?: DnsRecord;
	dkim?: DnsRecord[];
	dmarc?: DnsRecord;
	mailFrom?: DnsRecord[];
	tlsRpt?: DnsRecord;
};

export function normalizeDnsRecord(
	record: DnsRecord | null | undefined,
	fallbackType: DnsRecordPanelRecord['type']
): DnsRecordPanelRecord | null {
	if (!record?.value) return null;

	// The resolved host came from the absolute `hostname` field only when there is
	// no relative `host` (mirrors the `host ?? hostname ?? '@'` precedence below).
	const hostIsFqdn = record.host == null && record.hostname != null;

	return {
		type: record.type ?? fallbackType,
		host: record.host ?? record.hostname ?? '@',
		value: record.value,
		hostIsFqdn,
		...(record.priority !== undefined ? { priority: record.priority } : {}),
	};
}

export function hasDnsRecords(
	dnsRecords: DomainDnsRecords | null | undefined
): dnsRecords is DomainDnsRecords {
	if (!dnsRecords) return false;
	return Boolean(
		dnsRecords.spf || dnsRecords.dkim?.length || dnsRecords.dmarc || dnsRecords.mailFrom?.length
	);
}
