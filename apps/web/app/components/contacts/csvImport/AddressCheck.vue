<script setup lang="ts">
import { api } from '@owlat/api';
import { CircleWarningIcon, MailIcon, ShieldCheckIcon, TriangleWarningIcon } from '@coolicons/vue';

const props = defineProps<{
	csvImport: ReturnType<typeof useCsvImport>;
}>();

const { t } = useI18n();

/** Domains named per finding before "and N more". */
const LISTED_DOMAINS = 10;

const {
	isChecking,
	flags,
	undeliverableDomains,
	undeliverableCount,
	unknownCount,
	leaveOutUndeliverable,
	checkDomains,
} = props.csvImport.addressCheck;

const typoCount = computed(() => flags.value.typos.reduce((sum, typo) => sum + typo.count, 0));
const isClean = computed(
	() =>
		!isChecking.value &&
		undeliverableCount.value + typoCount.value + flags.value.roleCount + unknownCount.value === 0
);

// A failed check is not the operator's problem: the panel says how many
// addresses were not checked, so there is no toast.
const { run } = useBackendOperation(api.contacts.mailDomains.checkMailDomains, {
	type: 'action',
	label: () => t('components.contacts.csvImportModal.addressCheck.title'),
	announce: false,
	onError: () => true,
});

onMounted(() => {
	void checkDomains(async (domains) => {
		const outcome = await run({ domains });
		return outcome.ok ? outcome.result : null;
	});
});
</script>

<template>
	<section
		class="mb-4 p-4 rounded-lg border border-border-subtle space-y-3"
		data-testid="address-check"
	>
		<div role="status">
			<h4 class="flex items-center gap-2 text-sm font-medium text-text-primary">
				<ShieldCheckIcon class="w-4 h-4 text-text-tertiary shrink-0" aria-hidden="true" />
				{{ t('components.contacts.csvImportModal.addressCheck.title') }}
			</h4>
			<p v-if="isChecking" class="mt-1 text-sm text-text-tertiary">
				{{ t('components.contacts.csvImportModal.addressCheck.checking') }}
			</p>
			<p v-else-if="isClean" class="mt-1 text-sm text-text-tertiary">
				{{ t('components.contacts.csvImportModal.addressCheck.clean') }}
			</p>
		</div>

		<div v-if="undeliverableCount > 0" class="flex items-start gap-3">
			<TriangleWarningIcon class="w-4 h-4 text-warning shrink-0 mt-0.5" aria-hidden="true" />
			<div class="min-w-0">
				<p class="text-sm text-text-primary">
					{{
						t(
							'components.contacts.csvImportModal.addressCheck.undeliverable',
							{ count: undeliverableCount },
							undeliverableCount
						)
					}}
				</p>
				<ul class="mt-1 text-xs text-text-secondary space-y-0.5 break-words">
					<li v-for="entry in undeliverableDomains.slice(0, LISTED_DOMAINS)" :key="entry.domain">
						{{ t('components.contacts.csvImportModal.addressCheck.domainEntry', { ...entry }) }}
					</li>
					<li v-if="undeliverableDomains.length > LISTED_DOMAINS" class="text-text-tertiary">
						{{
							t('components.contacts.csvImportModal.preview.andMore', {
								count: undeliverableDomains.length - LISTED_DOMAINS,
							})
						}}
					</li>
				</ul>
				<!-- Offered once the answers are complete, so the count next to it is
					 the number of rows it leaves out. -->
				<UiCheckbox
					v-if="!isChecking"
					v-model="leaveOutUndeliverable"
					class="mt-2"
					:label="
						t(
							'components.contacts.csvImportModal.addressCheck.leaveOut',
							{ count: undeliverableCount },
							undeliverableCount
						)
					"
				/>
			</div>
		</div>

		<div v-if="typoCount > 0" class="flex items-start gap-3">
			<TriangleWarningIcon class="w-4 h-4 text-warning shrink-0 mt-0.5" aria-hidden="true" />
			<div class="min-w-0">
				<p class="text-sm text-text-primary">
					{{
						t(
							'components.contacts.csvImportModal.addressCheck.typos',
							{ count: typoCount },
							typoCount
						)
					}}
				</p>
				<ul class="mt-1 text-xs text-text-secondary space-y-0.5 break-words">
					<li v-for="typo in flags.typos.slice(0, LISTED_DOMAINS)" :key="typo.domain">
						{{ t('components.contacts.csvImportModal.addressCheck.typoEntry', { ...typo }) }}
					</li>
					<li v-if="flags.typos.length > LISTED_DOMAINS" class="text-text-tertiary">
						{{
							t('components.contacts.csvImportModal.preview.andMore', {
								count: flags.typos.length - LISTED_DOMAINS,
							})
						}}
					</li>
				</ul>
				<p class="mt-1 text-xs text-text-tertiary">
					{{ t('components.contacts.csvImportModal.addressCheck.typoHint') }}
				</p>
			</div>
		</div>

		<div v-if="flags.roleCount > 0" class="flex items-start gap-3">
			<MailIcon class="w-4 h-4 text-text-tertiary shrink-0 mt-0.5" aria-hidden="true" />
			<p class="text-sm text-text-secondary">
				{{
					t(
						'components.contacts.csvImportModal.addressCheck.roles',
						{ count: flags.roleCount },
						flags.roleCount
					)
				}}
			</p>
		</div>

		<div v-if="!isChecking && unknownCount > 0" class="flex items-start gap-3">
			<CircleWarningIcon class="w-4 h-4 text-text-tertiary shrink-0 mt-0.5" aria-hidden="true" />
			<p class="text-sm text-text-secondary">
				{{
					t(
						'components.contacts.csvImportModal.addressCheck.unknown',
						{ count: unknownCount },
						unknownCount
					)
				}}
			</p>
		</div>
	</section>
</template>
