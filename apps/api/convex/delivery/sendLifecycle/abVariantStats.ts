import type { CampaignStatField } from '../../lib/validators/campaigns';
import type { EmailSendDoc, SendRef, TransactionalSendDoc } from './types';

// ============================================================================
// Send lifecycle — the per-variant counters of an A/B campaign. A campaign send
// carries `abVariant`; its sent / delivered / first reader open / first reader
// click bump that variant's counters in the SAME shard write as the campaign's
// own counter, so the report compares variants of any size without reading
// their sends (`campaigns/abTest.ts`).
// ============================================================================

type AbVariant = 'A' | 'B';

const VARIANT_FIELDS = {
	A: {
		sent: 'statsVariantASent',
		delivered: 'statsVariantADelivered',
		opened: 'statsVariantAOpened',
		clicked: 'statsVariantAClicked',
	},
	B: {
		sent: 'statsVariantBSent',
		delivered: 'statsVariantBDelivered',
		opened: 'statsVariantBOpened',
		clicked: 'statsVariantBClicked',
	},
} as const satisfies Record<AbVariant, Record<string, CampaignStatField>>;

/** The `abVariant` to spread onto a `campaign_stats_*` effect, if any. */
export function abVariantOf(
	send: EmailSendDoc | TransactionalSendDoc,
	ref: SendRef
): { abVariant?: AbVariant } {
	if (ref.kind !== 'campaign') return {};
	const { abVariant } = send as EmailSendDoc;
	return abVariant === undefined ? {} : { abVariant };
}

/** The extra counter delta for a send of an A/B variant; empty otherwise. */
export function abVariantStatDelta(
	variant: AbVariant | undefined,
	event: 'sent' | 'delivered' | 'opened' | 'clicked'
): Partial<Record<CampaignStatField, number>> {
	return variant === undefined ? {} : { [VARIANT_FIELDS[variant][event]]: 1 };
}

/** One variant's counters, read back. */
export function abVariantCounts(
	stats: Readonly<Record<CampaignStatField, number>>,
	variant: AbVariant
): { sent: number; delivered: number; opened: number; clicked: number } {
	const fields = VARIANT_FIELDS[variant];
	return {
		sent: stats[fields.sent],
		delivered: stats[fields.delivered],
		opened: stats[fields.opened],
		clicked: stats[fields.clicked],
	};
}
