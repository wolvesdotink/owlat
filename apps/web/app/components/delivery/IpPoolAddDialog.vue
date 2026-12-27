<script setup lang="ts">
/**
 * Add a sending address: name it, say what it sends, and see what DNS has for
 * it. The lookups advise; adding is possible either way, because the mail
 * server keeps an address out of use until its own checks pass.
 */
import type { FunctionReturnType } from 'convex/server';
import { api } from '@owlat/api';
import { parseIpAddress } from '@owlat/shared/ipAddress';
import { OUTBOUND_IP_POOLS, type OutboundIpPool } from '@owlat/shared/outboundIpPools';
import { CircleCheckIcon, CircleHelpIcon, CircleWarningIcon } from '@coolicons/vue';

const props = defineProps<{
	open: boolean;
	/** Addresses already on the page, in canonical form. */
	existing: readonly string[];
}>();
const emit = defineEmits<{
	'update:open': [open: boolean];
	add: [ip: string, pools: OutboundIpPool[]];
}>();

const { t } = useI18n();

const address = ref('');
const pools = ref<OutboundIpPool[]>(['campaign']);
const result = ref<FunctionReturnType<typeof api.delivery.ipPools.checkAddress> | null>(null);
const report = computed(() => (result.value?.ok ? result.value : null));
const parsed = computed(() => parseIpAddress(address.value)?.address ?? null);
const hasTried = ref(false);

const error = computed(() => {
	if (!hasTried.value) return undefined;
	if (!parsed.value) return t('components.delivery.ipPools.add.refusal.invalid-address');
	if (props.existing.includes(parsed.value)) return t('components.delivery.ipPools.add.exists');
	if (result.value?.ok === false) {
		return t(`components.delivery.ipPools.add.refusal.${result.value.refusal}`);
	}
	return undefined;
});
const needsIpv6Setup = computed(
	() => result.value?.ok === false && result.value.refusal === 'ipv6-off'
);

const { run, isLoading: isChecking } = useBackendOperation(api.delivery.ipPools.checkAddress, {
	label: () => t('components.delivery.ipPools.add.operation'),
	type: 'action',
	announce: false,
});

async function check() {
	hasTried.value = true;
	const ip = parsed.value;
	if (!ip || props.existing.includes(ip)) return;
	const response = await run({ address: ip });
	// The field may name another address by the time the answer is here.
	if (response.ok && parsed.value === ip) result.value = response.result;
}

watch(address, () => {
	result.value = null;
	hasTried.value = false;
});
watch(
	() => props.open,
	(isOpen) => {
		if (!isOpen) return;
		address.value = '';
		pools.value = ['campaign'];
		result.value = null;
		hasTried.value = false;
	}
);

function toggle(pool: OutboundIpPool, isOn: boolean) {
	pools.value = OUTBOUND_IP_POOLS.filter((entry) =>
		entry === pool ? isOn : pools.value.includes(entry)
	);
}

const CHECK_ICON = {
	pass: { icon: CircleCheckIcon, class: 'text-success' },
	fail: { icon: CircleWarningIcon, class: 'text-warning' },
	unknown: { icon: CircleHelpIcon, class: 'text-text-tertiary' },
} as const;
const checks = computed(() =>
	(report.value?.checks ?? []).map((entry) => ({
		...entry,
		...CHECK_ICON[entry.status],
		title: t(`components.delivery.ipPools.check.${entry.id}.title`),
		detail: checkDetail(entry),
	}))
);

type Check = Extract<NonNullable<typeof result.value>, { ok: true }>['checks'][number];
function checkDetail(entry: Check): string {
	// The two that build on the reverse DNS name are open for another reason once it exists.
	if (entry.status === 'unknown' && report.value?.ptrName && entry.id !== 'spf') {
		if (entry.id === 'greeting') return t('components.delivery.ipPools.check.greeting.unset');
		return t('components.delivery.ipPools.checkFailed');
	}
	return t(`components.delivery.ipPools.check.${entry.id}.${entry.status}`, {
		ip: report.value?.address ?? '',
		ptr: report.value?.ptrName ?? '',
		ehlo: report.value?.ehloHostname ?? 'mail.example.com',
		domain: report.value?.returnPathDomain ?? '',
	});
}
const isAllClear = computed(() => checks.value.every((entry) => entry.status === 'pass'));

function add() {
	if (!report.value || pools.value.length === 0) return;
	emit('add', report.value.address, pools.value);
	emit('update:open', false);
}
</script>

<template>
	<UiModal
		:open="open"
		size="xl"
		:title="t('components.delivery.ipPools.add.title')"
		@update:open="emit('update:open', $event)"
	>
		<div class="space-y-6">
			<form @submit.prevent="check">
				<div class="flex flex-col gap-3 sm:flex-row sm:items-start">
					<UiInput
						v-model="address"
						class="min-w-0 flex-1"
						:label="t('components.delivery.ipPools.add.address')"
						:help-text="t('components.delivery.ipPools.add.addressHelp')"
						:error="error"
						placeholder="203.0.113.12"
						autocomplete="off"
						spellcheck="false"
						data-testid="ip-pool-add-address"
					/>
					<UiButton
						type="submit"
						variant="secondary"
						class="sm:mt-7"
						:loading="isChecking"
						data-testid="ip-pool-add-check"
					>
						{{ t('components.delivery.ipPools.add.check') }}
					</UiButton>
				</div>
				<NuxtLink
					v-if="needsIpv6Setup"
					to="/dashboard/admin/delivery/deliverability#ipv6-heading"
					class="mt-2 inline-block text-sm font-medium text-brand hover:text-brand-hover"
				>
					{{ t('components.delivery.ipPools.add.ipv6Link') }}
				</NuxtLink>
			</form>

			<fieldset>
				<legend class="mb-2 text-sm font-medium text-text-primary">
					{{ t('components.delivery.ipPools.add.sends') }}
				</legend>
				<div class="grid gap-3 sm:grid-cols-2">
					<div
						v-for="pool in OUTBOUND_IP_POOLS"
						:key="pool"
						class="rounded-lg border p-3 transition-colors duration-(--motion-fast)"
						:class="pools.includes(pool) ? 'border-brand/40 bg-brand/5' : 'border-border-default'"
					>
						<UiCheckbox
							:model-value="pools.includes(pool)"
							:label="t(`components.delivery.ipPools.stream.${pool}.name`)"
							:description="t(`components.delivery.ipPools.stream.${pool}.detail`)"
							:data-testid="`ip-pool-add-${pool}`"
							@update:model-value="toggle(pool, $event)"
						/>
					</div>
				</div>
			</fieldset>

			<!-- Always there, because a live region that appears with its text is not read out. -->
			<div aria-live="polite">
				<section v-if="report" data-testid="ip-pool-add-report">
					<h3 class="mb-2 text-sm font-medium text-text-primary">
						{{
							isAllClear
								? t('components.delivery.ipPools.add.allClear')
								: t('components.delivery.ipPools.add.someOpen')
						}}
					</h3>
					<ul class="divide-y divide-border-subtle rounded-lg border border-border-subtle">
						<li v-for="entry in checks" :key="entry.id" class="flex items-start gap-3 px-4 py-3">
							<component
								:is="entry.icon"
								class="mt-0.5 h-4 w-4 shrink-0"
								:class="entry.class"
								aria-hidden="true"
							/>
							<div class="min-w-0">
								<p class="font-medium text-text-primary">
									{{ entry.title }}
									<span class="sr-only">{{
										t(`components.delivery.ipPools.checkStatus.${entry.status}`)
									}}</span>
								</p>
								<p class="mt-0.5 break-words text-text-secondary">{{ entry.detail }}</p>
								<NuxtLink
									v-if="entry.id === 'greeting' && entry.status === 'fail'"
									to="/dashboard/admin/delivery/transport"
									class="mt-1 inline-block font-medium text-brand hover:text-brand-hover"
								>
									{{ t('components.delivery.ipPools.check.greeting.link') }}
								</NuxtLink>
							</div>
						</li>
					</ul>
					<UiErrorAlert
						v-if="report.sharesEgress"
						class="mt-3"
						variant="warning"
						:title="t('components.delivery.ipPools.add.natTitle')"
						:message="t('components.delivery.ipPools.add.natBody', { ip: report.address })"
					/>
				</section>
			</div>
		</div>

		<template #footer>
			<UiButton variant="secondary" @click="emit('update:open', false)">
				{{ t('common.cancel') }}
			</UiButton>
			<UiButton
				:disabled="!report || pools.length === 0"
				data-testid="ip-pool-add-confirm"
				@click="add"
			>
				{{ t('components.delivery.ipPools.add.confirm') }}
			</UiButton>
		</template>
	</UiModal>
</template>
