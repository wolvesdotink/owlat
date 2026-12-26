<script setup lang="ts">
/**
 * "Never send to Spam" for the sender of one message: the address, or the whole
 * domain when it is not one that everybody can get a mailbox at. The dialog
 * says what the rule does not do: it covers only mail that is proven to come
 * from the sender, and a harmful message still goes to Spam. Removing a block
 * of the same sender is part of the answer, so it is said before and after.
 *
 * The message itself moves to the Inbox only when nothing holds it in Spam.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { PostboxReaderSpamVerbs } from '~/composables/postbox/usePostboxReaderSpam';

const props = defineProps<{ messageId: string; spam: PostboxReaderSpamVerbs }>();
const emit = defineEmits<{ close: [] }>();

const { t } = useI18n();
const { showToast } = useToast();

const messageId = computed(() => props.messageId as Id<'mailMessages'>);
const {
	data: view,
	error,
	refetch,
} = useConvexQuery(api.mail.trustedSenders.forMessage, () => ({ messageId: messageId.value }));
const { run, isLoading } = useBackendOperation(api.mail.trustedSenders.add, {
	label: () => t('components.postbox.neverSpam.name'),
});

const scope = ref<'address' | 'domain'>('address');

/** Why the rule cannot be written here, for a viewer who came in through the palette. */
const refusal = computed(() => {
	switch (view.value?.refusal) {
		case 'connected':
			return t('components.postbox.neverSpam.connected');
		case 'owner':
			return t('components.postbox.neverSpam.ownersOnly');
		case 'address':
			return t('components.postbox.neverSpam.noAddress');
		default:
			return null;
	}
});

/** What happens to a block of this sender: it goes, or another filter keeps them in Spam. */
const blockNote = computed(() => {
	if (!view.value?.isBlocked) return null;
	return view.value.staysBlocked[scope.value]
		? t('components.postbox.neverSpam.blockStays')
		: t('components.postbox.neverSpam.blockGoes');
});

async function confirm() {
	const isFree = view.value?.hold === null;
	const outcome = await run({ messageId: messageId.value, scope: scope.value });
	if (!outcome.ok || !outcome.result) return;
	const { sender, isBlockRemoved, isStillBlocked } = outcome.result;
	if (isStillBlocked) {
		showToast(t('components.postbox.neverSpam.savedBlocked', { sender }), 'warning');
	} else {
		showToast(
			t(`components.postbox.neverSpam.${isBlockRemoved ? 'savedUnblocked' : 'saved'}`, { sender })
		);
	}
	emit('close');
	if (isFree && props.spam.isInSpam({ _id: props.messageId })) {
		props.spam.notSpamMessage(props.messageId);
	}
}
</script>

<template>
	<UiModal
		:open="true"
		size="md"
		:title="t('components.postbox.neverSpam.title')"
		@update:open="(open: boolean) => !open && emit('close')"
	>
		<UiQueryBoundary v-if="error" :error="error" @retry="refetch" />
		<p v-else-if="refusal" class="text-sm text-text-secondary">{{ refusal }}</p>
		<form v-else-if="view" class="space-y-4" @submit.prevent="confirm">
			<fieldset v-if="view.domain" class="space-y-2">
				<legend class="sr-only">{{ t('components.postbox.neverSpam.title') }}</legend>
				<UiSelectableListItem
					v-for="choice in ['address', 'domain'] as const"
					:key="choice"
					:model-value="scope"
					type="radio"
					name="never-spam-scope"
					:value="choice"
					:label="choice === 'address' ? view.address : view.domain"
					:description="t(`components.postbox.neverSpam.scope.${choice}`)"
					@update:model-value="scope = choice"
				/>
			</fieldset>
			<div v-else class="space-y-1 text-sm">
				<p class="font-medium break-all">{{ view.address }}</p>
				<p class="text-text-secondary">{{ t('components.postbox.neverSpam.sharedDomain') }}</p>
			</div>
			<div class="space-y-2 text-sm text-text-secondary">
				<p>{{ t('components.postbox.neverSpam.onlyProven') }}</p>
				<p v-if="blockNote" data-testid="never-spam-block">{{ blockNote }}</p>
				<p v-if="view.hold" class="text-warning" data-testid="never-spam-hold">
					{{ t(`components.postbox.neverSpam.hold.${view.hold}`) }}
				</p>
			</div>
			<div class="flex justify-end gap-2">
				<UiButton variant="ghost" type="button" :disabled="isLoading" @click="emit('close')">
					{{ t('common.cancel') }}
				</UiButton>
				<UiButton type="submit" :loading="isLoading">
					{{ t('components.postbox.neverSpam.name') }}
				</UiButton>
			</div>
		</form>
	</UiModal>
</template>
