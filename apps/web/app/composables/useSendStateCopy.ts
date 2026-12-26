/**
 * The words for where one outgoing email is, shared by the send pages and the
 * outgoing mail page so that both name the same state the same way.
 *
 * The facts come from `delivery/sendStage.ts`; nothing here decides a state.
 */
import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: this needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import { formatDateTime } from '~/utils/formatters';
import { transportIdLabel } from '~/utils/transportState';

export type SendState = FunctionReturnType<
	typeof api.delivery.outgoing.listOutgoing
>['page'][number]['state'];

const K = 'shared.sendState';

export function useSendStateCopy() {
	const { t } = useI18n();
	const providerName = (kind: string | null) =>
		kind ? t(transportIdLabel(kind)) : t(`${K}.anyProvider`);

	/** What keeps the email, when it waits; else what is happening to it now. */
	function reason({ stage, waiting, providerType }: SendState): string | null {
		if (waiting) {
			return t(`${K}.waiting.${waiting.reason}`, {
				provider: providerName(waiting.providerType ?? providerType),
			});
		}
		if (stage === 'preparing' || stage === 'at_own_server' || stage === 'awaiting_feedback') {
			return t(`${K}.now.${stage}`, { provider: providerName(providerType) });
		}
		return null;
	}

	/** Which provider carries it, and why it was not the first choice. */
	function route({ providerType, fallbackReason }: SendState): string | null {
		if (!providerType) return null;
		const provider = providerName(providerType);
		return fallbackReason
			? t(`${K}.routeFallback`, { provider, reason: t(`${K}.fallbackReason.${fallbackReason}`) })
			: t(`${K}.route`, { provider });
	}

	/** Since when it waits, when it is tried again, and when Owlat gives it up. */
	function times({ waiting, deadlineAt }: SendState): string[] {
		const lines: string[] = [];
		if (waiting) lines.push(t(`${K}.since`, { date: formatDateTime(waiting.since) }));
		if (waiting?.nextAttemptAt) {
			lines.push(t(`${K}.nextTry`, { date: formatDateTime(waiting.nextAttemptAt) }));
		}
		if (deadlineAt) lines.push(t(`${K}.deadline`, { date: formatDateTime(deadlineAt) }));
		return lines;
	}

	return { reason, route, times };
}
