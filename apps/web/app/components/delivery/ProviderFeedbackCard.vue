<script setup lang="ts">
/**
 * How one provider tells Owlat about bounces and complaints: the setup panel
 * its catalog entry declares, or nothing when its channel needs nothing from
 * the operator (our own MTA, which we wire ourselves).
 */
import { api } from '@owlat/api';
import {
	providerFeedbackPanel,
	providerFeedbackSigningKeyEnvVar,
	providerFeedbackWebhookUrl,
} from '~/utils/providerFeedbackPanel';
import { transportKindLabel } from '~/utils/transportState';
import { useLocalized } from '~/composables/useLocalized';

const props = defineProps<{ kind: string }>();

const localized = useLocalized();
const { public: runtime } = useRuntimeConfig();

const panel = computed(() => providerFeedbackPanel(props.kind));
// '' while the site URL is unknown, which the cards explain instead of showing
// a relative path no console can subscribe to.
const webhookUrl = computed(() =>
	providerFeedbackWebhookUrl(props.kind, runtime.convexSiteUrl || runtime.convexUrl)
);

// Presence-only facts plus the newest event's timestamp; no secret, no body.
const { data: status, refetch } = useOrganizationQuery(
	api.delivery.status.getProviderFeedbackStatus,
	() => (panel.value ? { transportId: props.kind } : undefined)
);
const hasEveryVariable = computed(() => status.value?.missingVariables.length === 0);
</script>

<template>
	<DeliverySignedWebhookCard
		v-if="panel === 'signed-webhook'"
		:provider-kind="kind"
		:provider-label="localized(transportKindLabel(kind))"
		:signing-key-env-var="providerFeedbackSigningKeyEnvVar(kind) ?? ''"
		:webhook-url="webhookUrl"
		:is-webhook-key-present="hasEveryVariable"
		:last-event-at="status?.lastEventAt ?? null"
		@refresh="refetch"
	/>
	<DeliverySnsTopicCard
		v-else-if="panel === 'sns-topic'"
		:webhook-url="webhookUrl"
		:is-topic-present="hasEveryVariable"
		:last-event-at="status?.lastEventAt ?? null"
		@refresh="refetch"
	/>
</template>
