<script setup lang="ts">
/**
 * What the reader says about an open message that is in Spam: why it is there
 * when the mailbox has a rule about its sender, and the two ways out. "Not
 * spam" moves this message; "Never send to Spam" also covers the next ones.
 *
 * A rule and a verdict that disagree need the reason said out loud: without it
 * a held message from a trusted sender looks like the rule is broken.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { usePostboxReaderSpamVerbs } from '~/composables/postbox/usePostboxReaderContext';

const props = defineProps<{ messageId: Id<'mailMessages'> }>();
const spam = usePostboxReaderSpamVerbs();

const { t } = useI18n();

const { data: view } = useConvexQuery(api.mail.trustedSenders.forMessage, () => ({
	messageId: props.messageId,
}));

const lines = computed(() => {
	const v = view.value;
	if (!v) return [];
	const sender = v.trustedAs ?? v.address;
	if (v.isBlocked) {
		return [t(`components.postbox.neverSpam.${v.trustedAs ? 'blockWins' : 'blocked'}`, { sender })];
	}
	if (v.trustedAs) {
		return v.hold
			? [
					t('components.postbox.neverSpam.trustedHeld', { sender }),
					t(`components.postbox.neverSpam.hold.${v.hold}`),
				]
			: [t('components.postbox.neverSpam.trustedEarlier', { sender })];
	}
	if (v.refusal === 'connected') return [t('components.postbox.neverSpam.connected')];
	return [t('components.postbox.neverSpam.question')];
});

const canTrust = computed(() => {
	const v = view.value;
	return !!v && v.refusal === null && (!v.trustedAs || v.isBlocked);
});
</script>

<template>
	<div
		v-if="view"
		class="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-border-subtle bg-bg-surface px-3 py-2 text-xs"
		data-testid="spam-bar"
	>
		<div class="min-w-0 flex-[1_1_18rem] space-y-1 break-words text-text-secondary">
			<p v-for="line in lines" :key="line">{{ line }}</p>
		</div>
		<div class="flex flex-wrap gap-2">
			<UiButton
				variant="secondary"
				size="sm"
				type="button"
				@click="spam?.notSpamMessage(messageId)"
			>
				{{ t('components.postbox.postboxThreadReader.notSpamOperation') }}
			</UiButton>
			<UiButton
				v-if="canTrust"
				variant="ghost"
				size="sm"
				type="button"
				@click="spam?.neverSpamSenderOf(messageId)"
			>
				{{ t('components.postbox.neverSpam.action') }}
			</UiButton>
		</div>
	</div>
</template>
