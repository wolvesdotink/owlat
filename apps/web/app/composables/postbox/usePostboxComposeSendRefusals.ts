/**
 * The refusals of `drafts.send` the composer explains itself instead of leaving
 * them to the standard error toast: an AI placeholder that is still open, and
 * the mailbox's sending limit. The limit is a notice that stays, because it says
 * when sending works again. A draft the limit put back after the undo window
 * carries the same facts on its row, so reopening it shows the same notice. A
 * file that must not be sent is found after the undo window only, so it is known
 * from the row alone.
 */

import type { Ref } from 'vue';
import type { api } from '@owlat/api';
import type { OperationError } from '@owlat/shared/operationError';
import type { FunctionReturnType } from 'convex/server';
import { freshDraftGaps, isDraftGapsRefusal } from '~/utils/answerDraft';

export type SendLimitHit = NonNullable<
	NonNullable<FunctionReturnType<typeof api.mail.drafts.get>>['sendLimitHit']
>;

export type BlockedAttachment = NonNullable<
	NonNullable<FunctionReturnType<typeof api.mail.drafts.get>>['blockedAttachment']
>;

export function usePostboxComposeSendRefusals(o: {
	bodyHtml: Readonly<Ref<string>>;
	/** To, Cc and Bcc. */
	recipients: ReadonlyArray<Readonly<Ref<string[]>>>;
}) {
	const { t } = useI18n();
	const { showToast } = useToast();
	const sendLimitHit = ref<SendLimitHit | null>(null);
	const blockedAttachment = ref<BlockedAttachment | null>(null);

	/** `onError` of the send: true when the refusal is on screen already. */
	function claim(op: OperationError): boolean {
		if (isDraftGapsRefusal(op)) {
			// Send is disabled for a gap already, so this is a race (one typed in the
			// last moment); say it the same way.
			const count = Math.max(1, freshDraftGaps(o.bodyHtml.value).length);
			showToast(t('components.postbox.postboxComposerFooter.gapsLeft', { count }, count), 'error');
			return true;
		}
		const hit = op.data?.['sendLimitHit'];
		if (!hit) return false;
		sendLimitHit.value = hit as SendLimitHit;
		return true;
	}

	/** The limit to show: not one the message fits since recipients were removed. */
	const sendLimitNotice = computed(() => {
		const hit = sendLimitHit.value;
		if (!hit || hit.retryAt !== undefined) return hit;
		const addresses = o.recipients.flatMap((list) => list.value.map((a) => a.toLowerCase()));
		return new Set(addresses).size > hit.limit ? hit : null;
	});

	return { claim, sendLimitHit, sendLimitNotice, blockedAttachment };
}
