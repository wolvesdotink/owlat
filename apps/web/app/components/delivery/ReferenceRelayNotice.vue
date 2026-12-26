<script setup lang="ts">
/**
 * The single-reference-relay warning, on the two screens where the
 * consequence is visible: the delivery provider page (where relays are chosen)
 * and the cells page (where the share it freezes is watched).
 *
 * SELF-QUERYING on purpose. The finding belongs to the deployment, not to
 * whatever a page happens to have loaded, and both hosts are already at the
 * file-size cap — a shared component that answers its own question keeps each
 * of them to one tag. The read is the same live `getAlignmentArms` the transport
 * wizard uses, so the two never disagree.
 *
 * Renders NOTHING in every healthy configuration, including the standalone one
 * (`reference.kind === 'none'`): a deployment with no relay is a supported shape
 * and must never see a warning about a second arm it deliberately does
 * not have.
 */
import { api } from '@owlat/api';
import { sharesMailBetweenProviders } from '~/utils/providerRouteOptions';
import { referenceRelayNotice } from '~/utils/referenceRelay';
import { useLocalized } from '~/composables/useLocalized';
import { TriangleWarningIcon } from '@coolicons/vue';

const { data: alignmentArms } = useOrganizationQuery(
	api.delivery.alignmentPreflight.getAlignmentArms
);

/**
 * Only where a provider shares mail with our own server. One that is merely the
 * fallback is never compared with it, so a second one costs nothing. The migration
 * guide shows the notice before there is a split, because it is about to set one up.
 */
const props = defineProps<{ splitOnly?: boolean }>();
const { data: routes } = useOrganizationQuery(api.delivery.providerRoutes.listRoutes, () =>
	props.splitOnly ? {} : undefined
);

const notice = computed(() =>
	props.splitOnly && !sharesMailBetweenProviders(routes.value ?? [])
		? null
		: referenceRelayNotice(alignmentArms.value)
);

/**
 * The notice's own copy lives in `utils/referenceRelay` as i18n keys rather than
 * sentences (the registry convention for module-scope definitions); a plain
 * string is still accepted, which is what the backend's verbatim detail — the
 * sentence naming the relays — stays.
 */
const localized = useLocalized();
</script>

<template>
	<div
		v-if="notice"
		class="card border-warning/30 bg-warning/5 p-5"
		data-testid="reference-relay-notice"
	>
		<div class="flex gap-3">
			<TriangleWarningIcon class="w-5 h-5 text-warning shrink-0 mt-0.5" />
			<div class="min-w-0 space-y-1.5">
				<h3 class="text-base font-medium text-text-primary">{{ localized(notice.title) }}</h3>
				<!-- The backend's own sentence, verbatim: it names the relays. -->
				<p class="text-sm text-text-secondary" data-testid="reference-relay-detail">
					{{ notice.detail }}
				</p>
				<p class="text-sm text-text-secondary">{{ localized(notice.remedy) }}</p>
			</div>
		</div>
	</div>
</template>
