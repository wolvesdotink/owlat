<script setup lang="ts">
/** The invitation page once the person has joined: what they got, and the way in. */
import { CheckIcon } from '@coolicons/vue';

defineProps<{
	organizationName: string;
	claimedMailboxAddress: string;
	reservedAwaitingAddress: string;
	claimedInboxAddresses: string[];
	hasClaims: boolean;
}>();

const { t } = useI18n();
</script>

<template>
	<div>
		<UiIconBox
			:icon="CheckIcon"
			size="xl"
			variant="success"
			rounded="2xl"
			class="mx-auto mb-6"
			aria-hidden="true"
		/>
		<h1 class="text-xl font-semibold text-text-primary mb-2">
			{{ t('invite.accept.successTitle') }}
		</h1>
		<p class="text-text-secondary mb-2">
			{{
				t('invite.accept.successBody', {
					organization: organizationName || t('invite.accept.defaultWorkspace'),
				})
			}}
		</p>
		<I18nT
			v-if="claimedMailboxAddress"
			keypath="invite.accept.mailboxReady"
			tag="p"
			scope="global"
			class="text-text-secondary mb-2"
		>
			<template #address>
				<code class="text-text-primary">{{ claimedMailboxAddress }}</code>
			</template>
		</I18nT>
		<I18nT
			v-else-if="reservedAwaitingAddress"
			keypath="invite.accept.mailboxReserved"
			tag="p"
			scope="global"
			class="text-text-secondary mb-2"
		>
			<template #address>
				<code class="text-text-primary">{{ reservedAwaitingAddress }}</code>
			</template>
		</I18nT>
		<I18nT
			v-for="addr in claimedInboxAddresses"
			:key="addr"
			keypath="invite.accept.teamInboxAdded"
			tag="p"
			scope="global"
			class="text-text-secondary mb-2"
		>
			<template #address>
				<code class="text-text-primary">{{ addr }}</code>
			</template>
		</I18nT>
		<p v-if="!hasClaims" class="text-text-tertiary text-sm mb-6">
			{{ t('invite.accept.redirecting') }}
		</p>
		<div v-else class="mb-6" />
		<UiButton full-width to="/welcome">{{ t('invite.accept.getStarted') }}</UiButton>
	</div>
</template>
