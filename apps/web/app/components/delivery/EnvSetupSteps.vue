<script setup lang="ts">
/**
 * The one way a page asks an operator for an environment variable.
 *
 * The variables live in the server's `.env` whoever sets them. An admin types
 * the values here and the server writes them; the `.env` lines and the `owlat`
 * commands stay one click away for whoever keeps their configuration in files.
 * Where the web app cannot write the file (the desktop app, a variable the
 * installer owns, a server without the updater) those blocks are shown instead
 * of the form.
 *
 * The page owns the question "is it set?" (it already reads a query that
 * answers it); this component asks it to look again, by emitting `refresh`
 * after a save and on an interval while the answer is no. Values only ever go
 * to the server: nothing here can show one that is already set.
 */
import { defineAsyncComponent } from 'vue';
import { ENV_CONNECTION_POLL_MS } from '~/utils/deliveryEnvSnippet';
import { composedSendProviderCatalogEntry } from '~/utils/composedSendProviderCatalog';
import { isServerSettingKey } from '@owlat/shared/serverSettings';
import { useServerSettings } from '~/composables/useServerSettings';
import { isDesktopRuntime } from '~/lib/desktop/activeWorkspace';
import EnvSetupForm from './EnvSetupForm.vue';
import EnvSetupSnippets from './EnvSetupSnippets.vue';
import ServerSettingsNotice from './ServerSettingsNotice.vue';
import { CircleCheckIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

// Loaded when a provider form opens: it brings the whole credential form along.
const EnvSetupRelayForm = defineAsyncComponent({
	loader: () => import('./EnvSetupRelayForm.vue'),
	suspensible: false,
});

const props = withDefaults(
	defineProps<{
		/** Variable names the server still needs, in the order to show them. */
		variables: readonly string[];
		/** The provider they belong to, when they are its credentials. */
		kind?: string;
		/** The server reports the change as live. */
		connected: boolean;
		/** Sentence shown once connected; defaults to "Connected". */
		connectedLabel?: string;
		/** Poll cadence while waiting. */
		pollIntervalMs?: number;
		/**
		 * Non-secret values the page built itself (never a credential), saved as
		 * they are and filled into both blocks instead of a placeholder.
		 */
		values?: Readonly<Record<string, string>>;
		/** Input labels the page knows better, by variable name. */
		labels?: Readonly<Record<string, string>>;
		/**
		 * Whether the page waits for the server to have the value. Without that,
		 * nothing polls or claims to be waiting.
		 */
		awaitConnection?: boolean;
		/** What loads the change after `owlat env`; defaults to `owlat apply`. */
		applyCommands?: readonly string[];
		/** Offer new values once connected. */
		replaceable?: boolean;
		/** Offer to unset the variables once connected. */
		removable?: boolean;
		/** The page cannot tell whether they are set, so removing is always offered. */
		isPresenceUnknown?: boolean;
		/** Another control on the page sets these, so fold the `.env` way too. */
		foldEnv?: boolean;
	}>(),
	{
		kind: undefined,
		connectedLabel: undefined,
		pollIntervalMs: ENV_CONNECTION_POLL_MS,
		values: undefined,
		labels: undefined,
		awaitConnection: true,
		applyCommands: undefined,
	}
);

const emit = defineEmits<{ refresh: [] }>();

const { t } = useI18n();
const { isSaving, notice, save } = useServerSettings();

const isReplacing = ref(false);
const wasReplaced = ref(false);
const isEnvOpen = ref(false);
/** Remounts the form after a save, which drops the entered values from memory. */
const formRound = ref(0);

/** The desktop app ships no server routes, so there the `.env` file stays the only way. */
const canSave = computed(
	() =>
		!isDesktopRuntime() && props.variables.length > 0 && props.variables.every(isServerSettingKey)
);
const isEditing = computed(
	() => props.variables.length > 0 && (!props.connected || isReplacing.value)
);
/** The provider's own form, unless only some of its variables are asked for. */
const formKind = computed(() => {
	const required = composedSendProviderCatalogEntry(props.kind)?.requiredEnvVars ?? [];
	const isWhole = required.length > 0 && required.every((key) => props.variables.includes(key));
	return isWhole ? props.kind : undefined;
});
const hasFoldedEnv = computed(() => canSave.value || props.foldEnv);
const isWaiting = computed(
	() => !props.connected && props.variables.length > 0 && props.awaitConnection
);
const shownNotice = computed(() =>
	// "Connected" says it already.
	props.connected && notice.value?.kind === 'saved' && !wasReplaced.value ? null : notice.value
);

async function onSave(values: Record<string, string>) {
	const wasConnected = props.connected;
	if (await save(values)) {
		wasReplaced.value = wasConnected;
		isReplacing.value = false;
		formRound.value++;
		emit('refresh');
	} else if (notice.value?.kind === 'unavailable') {
		isEnvOpen.value = true;
	}
}

function remove() {
	return onSave(Object.fromEntries(props.variables.map((variable) => [variable, ''])));
}

// Another provider or variable is another question.
watch(
	() => [props.kind, props.variables.join()].join(':'),
	() => {
		isReplacing.value = false;
		// The list empties when the values arrive; what was said about them stays.
		if (props.variables.length > 0) notice.value = null;
	}
);

let timer: ReturnType<typeof setInterval> | null = null;

function stopPolling(): void {
	if (timer !== null) {
		clearInterval(timer);
		timer = null;
	}
}

watch(
	isWaiting,
	(waiting) => {
		stopPolling();
		if (waiting) timer = setInterval(() => emit('refresh'), props.pollIntervalMs);
	},
	{ immediate: true }
);

onBeforeUnmount(stopPolling);
</script>

<template>
	<div class="space-y-4" data-testid="env-setup-steps">
		<div v-if="connected" class="flex flex-wrap items-center gap-x-3 gap-y-2">
			<p
				class="inline-flex items-center gap-1.5 text-sm font-medium text-success"
				role="status"
				data-testid="env-setup-connected"
			>
				<CircleCheckIcon class="h-4 w-4" />
				{{ connectedLabel ?? t('components.delivery.envSetupSteps.connected') }}
			</p>
			<UiButton
				v-if="replaceable && canSave"
				variant="ghost"
				size="sm"
				:aria-expanded="isReplacing"
				data-testid="env-setup-replace"
				@click="isReplacing = !isReplacing"
			>
				{{ isReplacing ? t('common.cancel') : t('components.delivery.envSetupSteps.replace') }}
			</UiButton>
			<UiButton
				v-if="removable && canSave && !isReplacing"
				variant="ghost"
				size="sm"
				:loading="isSaving"
				data-testid="env-setup-remove"
				@click="remove"
			>
				{{ t('components.delivery.envSetupSteps.remove') }}
			</UiButton>
		</div>

		<template v-if="isEditing && canSave">
			<EnvSetupRelayForm
				v-if="formKind"
				:key="`${formKind}-${formRound}`"
				:kind="formKind"
				:is-saving="isSaving"
				@save="onSave"
			/>
			<EnvSetupForm
				v-else
				:key="`${variables.join()}-${formRound}`"
				:variables="variables"
				:values="values"
				:labels="labels"
				:is-saving="isSaving"
				@save="onSave"
			/>
			<UiButton
				v-if="removable && isPresenceUnknown"
				variant="ghost"
				size="sm"
				:loading="isSaving"
				data-testid="env-setup-remove"
				@click="remove"
			>
				{{ t('components.delivery.envSetupSteps.remove') }}
			</UiButton>
		</template>

		<ServerSettingsNotice :notice="shownNotice" />

		<template v-if="isEditing">
			<UiDisclosure
				v-if="hasFoldedEnv"
				v-model="isEnvOpen"
				:label="t('components.delivery.envSetupSteps.envInstead')"
				data-testid="env-setup-env-toggle"
			>
				<EnvSetupSnippets :variables="variables" :values="values" :apply-commands="applyCommands" />
			</UiDisclosure>
			<EnvSetupSnippets
				v-else
				:variables="variables"
				:values="values"
				:apply-commands="applyCommands"
			/>

			<div
				v-if="isWaiting && (isEnvOpen || !hasFoldedEnv)"
				class="flex flex-wrap items-center gap-x-3 gap-y-2"
			>
				<p
					class="inline-flex items-center gap-1.5 text-xs text-text-secondary"
					role="status"
					aria-live="polite"
					data-testid="env-setup-waiting"
				>
					<SpinnerIcon class="h-3.5 w-3.5" aria-hidden="true" />
					{{ t('components.delivery.envSetupSteps.waiting') }}
				</p>
				<UiButton
					variant="ghost"
					size="sm"
					data-testid="env-setup-check-now"
					@click="emit('refresh')"
				>
					{{ t('components.delivery.envSetupSteps.checkNow') }}
				</UiButton>
			</div>
		</template>
	</div>
</template>
