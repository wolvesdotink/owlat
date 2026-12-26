/**
 * The words for mail that waits for a relay, shared by the delivery hub's
 * transport card and the campaign report so both name the cause the same way.
 */
import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: this needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import { formatDateTime } from '~/utils/formatters';
import { useNow } from '~/composables/useNow';

export type RelayWaits = FunctionReturnType<
	typeof api.delivery.status.getTransportSummary
>['relayWaits'];
export type RelayWait = RelayWaits['campaign'][number];

const K = 'shared.relayWait';

export function useRelayWaitCopy() {
	const { t } = useI18n();
	// A wait ends by time, and nothing is written when it does.
	const now = useNow({ intervalMs: 30_000 });
	return {
		isInForce: (wait: Pick<RelayWait, 'expiresAt'>) => now.value < wait.expiresAt,
		title: ({ reason, provider }: Pick<RelayWait, 'reason' | 'provider'>) =>
			t(`${K}.title.${reason}`, { provider }),
		body: ({ reason, provider }: Pick<RelayWait, 'reason' | 'provider'>) =>
			t(`${K}.body.${reason}`, { provider }),
		since: (since: number, whose: keyof RelayWaits | 'any') =>
			t(`${K}.since.${whose}`, { date: formatDateTime(since) }),
	};
}
