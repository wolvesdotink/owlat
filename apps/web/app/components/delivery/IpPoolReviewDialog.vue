<script setup lang="ts">
/**
 * The last look before the mail server restarts: what changes, the SPF record
 * the new set of addresses needs, and what the restart means for mail.
 */
import type { FunctionReturnType } from 'convex/server';
import { api } from '@owlat/api';
import type { OutboundIpPools } from '@owlat/shared/outboundIpPools';
import type { ServerSettingsNotice as Notice } from '~/composables/useServerSettings';
import { poolEnvValues, type PoolProblem, type PoolRow } from '~/utils/ipPools';
import EnvSetupSnippets from './EnvSetupSnippets.vue';
import ServerSettingsNotice from './ServerSettingsNotice.vue';
import { ArrowLeftRightIcon, CheckIcon, CopyIcon, MinusIcon, PlusIcon } from '@coolicons/vue';

const props = defineProps<{
	open: boolean;
	changes: readonly PoolRow[];
	pools: OutboundIpPools;
	/** Why these pools cannot be applied; they can change while this is open. */
	problems: readonly PoolProblem[];
	isSaving: boolean;
	notice: Notice | null;
	/** Whether this app can write the server's `.env`. */
	canSave: boolean;
}>();
const emit = defineEmits<{ 'update:open': [open: boolean]; apply: [] }>();

const { t } = useI18n();
const { copy, isCopied } = useCopyToClipboard();

const CHANGE = {
	added: { icon: PlusIcon, class: 'bg-success/10 text-success' },
	removed: { icon: MinusIcon, class: 'bg-error/10 text-error' },
	moved: { icon: ArrowLeftRightIcon, class: 'bg-bg-surface text-text-secondary' },
	none: { icon: ArrowLeftRightIcon, class: '' },
} as const;
function sends(row: PoolRow): string {
	return row.change === 'removed'
		? t('components.delivery.ipPools.review.stops')
		: t(`components.delivery.ipPools.review.sends.${row.pools.join('-')}`);
}

const spf = ref<FunctionReturnType<typeof api.delivery.ipPools.checkSpf> | null>(null);
const { run: checkSpf } = useBackendOperation(api.delivery.ipPools.checkSpf, {
	label: () => t('components.delivery.ipPools.review.spfOperation'),
	type: 'action',
	announce: false,
	// The dialog works without the answer.
	onError: () => true,
});
const missingSpf = computed(() => (spf.value?.status === 'missing' ? spf.value : null));

// Joined, so a sync that brings the same addresses again asks nothing.
const addressKey = computed(() =>
	props.open
		? [...new Set([...props.pools.transactional, ...props.pools.campaign])].sort().join(',')
		: ''
);
watch(
	addressKey,
	async (key) => {
		spf.value = null;
		if (key === '') return;
		const answer = await checkSpf({ addresses: key.split(',') });
		// A slower answer for an earlier set would leave an address out of the record.
		if (answer.ok && key === addressKey.value) spf.value = answer.result;
	},
	{ immediate: true }
);

const envValues = computed(() => poolEnvValues(props.pools));
const showsSnippets = computed(() => !props.canSave || props.notice?.kind === 'unavailable');
</script>

<template>
	<UiModal
		:open="open"
		size="xl"
		:persistent="isSaving"
		:closable="!isSaving"
		:title="t('components.delivery.ipPools.review.title')"
		@update:open="emit('update:open', $event)"
	>
		<div class="space-y-6">
			<ul class="space-y-3" data-testid="ip-pool-review-changes">
				<li v-for="row in changes" :key="row.ip" class="flex items-center gap-3">
					<span
						class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
						:class="CHANGE[row.change].class"
					>
						<component :is="CHANGE[row.change].icon" class="h-4 w-4" aria-hidden="true" />
					</span>
					<div class="min-w-0">
						<p class="break-all font-mono text-text-primary">{{ row.ip }}</p>
						<p class="text-text-secondary">{{ sends(row) }}</p>
					</div>
				</li>
			</ul>

			<div v-if="problems.length > 0" role="alert" data-testid="ip-pool-review-problems">
				<p v-for="problem in problems" :key="problem.pool" class="text-error">
					{{ t(`components.delivery.ipPools.problem.${problem.reason}.${problem.pool}`) }}
				</p>
			</div>

			<!-- A focused button's changed name is not announced, so the copy is. -->
			<p class="sr-only" aria-live="polite">{{ isCopied('spf') ? t('common.copied') : '' }}</p>
			<section
				v-if="missingSpf"
				class="rounded-lg border border-warning/30 bg-warning/5 p-4"
				data-testid="ip-pool-review-spf"
			>
				<h3 class="font-medium text-text-primary">
					{{ t('components.delivery.ipPools.review.spfTitle') }}
				</h3>
				<p class="mt-1 text-text-secondary">
					{{
						t(
							missingSpf.replaces
								? 'components.delivery.ipPools.review.spfReplace'
								: 'components.delivery.ipPools.review.spfCreate',
							{ domain: missingSpf.domain }
						)
					}}
				</p>
				<div class="mt-3 flex items-start gap-2 rounded-lg bg-bg-elevated px-3 py-2">
					<code class="min-w-0 flex-1 select-all break-all font-mono text-xs text-text-primary">{{
						missingSpf.record
					}}</code>
					<UiButton
						variant="ghost"
						size="sm"
						:aria-label="
							isCopied('spf') ? t('common.copied') : t('components.delivery.ipPools.review.spfCopy')
						"
						@click="copy(missingSpf.record, 'spf')"
					>
						<component :is="isCopied('spf') ? CheckIcon : CopyIcon" class="h-4 w-4" />
					</UiButton>
				</div>
			</section>

			<template v-if="showsSnippets">
				<ServerSettingsNotice :notice="notice" />
				<p v-if="!canSave" class="text-text-secondary">
					{{ t('components.delivery.ipPools.review.byHand') }}
				</p>
				<EnvSetupSnippets
					v-if="problems.length === 0"
					:variables="Object.keys(envValues)"
					:values="envValues"
				/>
			</template>
			<template v-else>
				<p class="text-text-secondary">{{ t('components.delivery.ipPools.review.restart') }}</p>
				<ServerSettingsNotice :notice="notice" />
			</template>
		</div>

		<template #footer>
			<UiButton variant="secondary" :disabled="isSaving" @click="emit('update:open', false)">
				{{ showsSnippets ? t('common.close') : t('common.cancel') }}
			</UiButton>
			<UiButton
				v-if="!showsSnippets"
				:loading="isSaving"
				:disabled="problems.length > 0 || changes.length === 0"
				data-testid="ip-pool-apply"
				@click="emit('apply')"
			>
				{{ t('components.delivery.ipPools.review.apply') }}
			</UiButton>
		</template>
	</UiModal>
</template>
