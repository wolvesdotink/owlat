<script setup lang="ts">
/**
 * The `.env` lines and the `owlat` commands that set the same variables, ready
 * to copy. Names only, unless the page built a non-secret value itself: both
 * blocks end at the `=` / `<value>`, never at a secret.
 */
import { buildDeliveryEnvSnippet, buildEnvCliCommands } from '~/utils/deliveryEnvSnippet';
import { CheckIcon, CopyIcon } from '@coolicons/vue';

const props = defineProps<{
	variables: readonly string[];
	values?: Readonly<Record<string, string>>;
	/** What loads the change after `owlat env`; defaults to `owlat apply`. */
	applyCommands?: readonly string[];
}>();

const { t } = useI18n();
const { copy, isCopied } = useCopyToClipboard();

const blocks = computed(() => [
	{
		id: 'env',
		text: buildDeliveryEnvSnippet(props.variables, props.values),
		title: t('components.delivery.envSetupSteps.envTitle'),
		copyLabel: t('components.delivery.envSetupSteps.copyEnv'),
	},
	{
		id: 'cli',
		text: buildEnvCliCommands(props.variables, props.values, props.applyCommands),
		title: t('components.delivery.envSetupSteps.cliTitle'),
		copyLabel: t('components.delivery.envSetupSteps.copyCommands'),
	},
]);
</script>

<template>
	<div class="space-y-4">
		<!-- A focused button's changed name is not announced, so the copy is. -->
		<p class="sr-only" aria-live="polite">
			{{ isCopied('env-setup-env') || isCopied('env-setup-cli') ? t('common.copied') : '' }}
		</p>
		<div v-for="block in blocks" :key="block.id">
			<div class="mb-2 flex items-center justify-between gap-3">
				<p class="text-xs font-medium text-text-primary">{{ block.title }}</p>
				<UiButton
					variant="ghost"
					size="sm"
					:aria-label="isCopied(`env-setup-${block.id}`) ? t('common.copied') : block.copyLabel"
					:data-testid="`env-setup-copy-${block.id}`"
					@click="copy(block.text, `env-setup-${block.id}`)"
				>
					<component
						:is="isCopied(`env-setup-${block.id}`) ? CheckIcon : CopyIcon"
						class="h-3.5 w-3.5"
						:class="isCopied(`env-setup-${block.id}`) ? 'text-success' : ''"
					/>
					{{ isCopied(`env-setup-${block.id}`) ? t('common.copied') : t('common.copy') }}
				</UiButton>
			</div>
			<pre
				class="select-all overflow-x-auto rounded-lg bg-bg-surface px-3 py-2 font-mono text-xs text-text-primary"
				:data-testid="`env-setup-${block.id}`"
				>{{ block.text }}</pre>
			<p v-if="block.id === 'env' && !values" class="mt-1.5 text-xs text-text-tertiary">
				{{ t('components.delivery.envSetupSteps.blankValues') }}
			</p>
		</div>
		<a
			href="https://docs.owlat.app/developer/environment-variables"
			target="_blank"
			rel="noopener"
			class="inline-block text-xs text-brand underline hover:text-brand-hover"
			>{{ t('components.delivery.envSetupSteps.guideLink') }}</a
		>
	</div>
</template>
