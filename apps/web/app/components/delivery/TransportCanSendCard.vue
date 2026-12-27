<script setup lang="ts">
/**
 * The send-path verdict card: can this deployment send mail, and — when it
 * cannot — the form for the environment variables the active transport is
 * missing.
 *
 * Extracted from `pages/dashboard/admin/delivery/transport.vue`, which crossed
 * the 500-LOC split guideline. Names only ever reach here: `getStatus` returns
 * the PRESENCE of each required variable, never its value, so nothing secret
 * can be rendered or copied out of this card.
 *
 * The remedy is the shared `DeliveryEnvSetupSteps` block, so this card says
 * the same thing every other Delivery page says when it needs a variable, and
 * it asks the page to re-read the status while it waits. Once the server
 * reports the variables present the card flips to "can send" and says
 * "Connected" — but only if this visit started out waiting, so a healthy
 * deployment is not congratulated on every page load.
 */
import DeliveryEnvSetupSteps from '~/lib/envSetupStepsAsync';
import { CircleCheckIcon, TriangleWarningIcon } from '@coolicons/vue';

const props = defineProps<{
	canSend: boolean;
	/** Missing variable names, in the order to show them. Empty hides the remedy. */
	missingEnv: readonly string[];
	/** The active provider, whose credentials are missing. */
	kind?: string;
}>();

const emit = defineEmits<{ refresh: [] }>();

const { t } = useI18n();

/** Picked under "Change provider" on the same page, credentials included. */
const needsProvider = computed(() => props.missingEnv.includes('EMAIL_PROVIDER'));

const wasWaiting = ref(!props.canSend && props.missingEnv.length > 0);
watch(
	() => !props.canSend && props.missingEnv.length > 0,
	(waiting) => {
		if (waiting) wasWaiting.value = true;
	}
);
const showConnected = computed(() => props.canSend && wasWaiting.value);
</script>

<template>
	<UiCard padding="none" overflow="hidden">
		<div class="p-6 flex items-start gap-4" :class="canSend ? 'bg-success/5' : 'bg-error/5'">
			<UiIconBox
				:icon="canSend ? CircleCheckIcon : TriangleWarningIcon"
				size="lg"
				:variant="canSend ? 'success' : 'error'"
				class="shrink-0"
			/>
			<div class="flex-1 min-w-0">
				<h2 class="text-base font-medium" :class="canSend ? 'text-success' : 'text-error'">
					{{
						canSend
							? t('dashboard.admin.delivery.transport.canSend.yes')
							: t('dashboard.admin.delivery.transport.canSend.no')
					}}
				</h2>
				<p class="text-sm text-text-secondary mt-1">
					{{
						canSend
							? t('dashboard.admin.delivery.transport.canSend.yesBody')
							: t('dashboard.admin.delivery.transport.canSend.noBody')
					}}
				</p>

				<!-- Actionable remedy: inputs for the MISSING vars, then a live
				     "Connected" once the server has them. -->
				<DeliveryEnvSetupSteps
					v-if="(!canSend && missingEnv.length > 0) || showConnected"
					class="mt-4"
					:variables="missingEnv"
					:kind="kind"
					:fold-env="needsProvider"
					:connected="canSend"
					:connected-label="t('dashboard.admin.delivery.transport.canSend.connected')"
					@refresh="emit('refresh')"
				/>
			</div>
		</div>
	</UiCard>
</template>
