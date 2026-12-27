<script setup lang="ts">
import type { HandleDuplicates } from '~/composables/useCsvImport';
import { CircleWarningIcon, EyeIcon, EyeOffIcon } from '@coolicons/vue';

defineProps<{
	selectedIntegration: 'mailchimp' | 'stripe' | 'mandrill' | null;
	/** The modal's reactive form state; the inputs write into it in place. */
	credentials: {
		mailchimp: { apiKey: string; listId: string; showApiKey: boolean };
		stripe: { apiKey: string; showApiKey: boolean };
	};
	availableLists: Array<{ _id: string; name: string }>;
}>();

const handleDuplicates = defineModel<HandleDuplicates>('handleDuplicates', { required: true });
const selectedTopicId = defineModel<string | null>('selectedTopicId', { required: true });
const importSuppressions = defineModel<boolean>('importSuppressions', { required: true });

const { t } = useI18n();

const fieldId = useId();

/** `>` cannot live in a message value (the catalog guard rejects markup), so the
 *  breadcrumb separator is passed in as a value. */
const chevron = '>';
</script>

<template>
	<div>
		<!-- Mailchimp Config -->
		<div v-if="selectedIntegration === 'mailchimp'" class="space-y-4">
			<div>
				<label for="credentials-mailchimp-apikey" class="label"
					>{{ t('components.contacts.integrationImportModal.configure.mailchimpApiKey') }}
					<span class="text-error">*</span></label
				>
				<div class="relative">
					<input
						id="credentials-mailchimp-apikey"
						v-model="credentials.mailchimp.apiKey"
						autocomplete="off"
						:type="credentials.mailchimp.showApiKey ? 'text' : 'password'"
						:placeholder="
							t('components.contacts.integrationImportModal.configure.mailchimpApiKeyPlaceholder')
						"
						class="input pr-10 pointer-coarse:pr-12"
					/>
					<button
						type="button"
						class="absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center size-8 pointer-coarse:size-11 rounded text-text-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
						:aria-label="
							credentials.mailchimp.showApiKey
								? t('components.contacts.integrationImportModal.configure.hideKey')
								: t('components.contacts.integrationImportModal.configure.showKey')
						"
						:aria-pressed="credentials.mailchimp.showApiKey"
						:aria-controls="'credentials-mailchimp-apikey'"
						@click="credentials.mailchimp.showApiKey = !credentials.mailchimp.showApiKey"
					>
						<EyeIcon v-if="!credentials.mailchimp.showApiKey" class="w-4 h-4" />
						<EyeOffIcon v-else class="w-4 h-4" />
					</button>
				</div>
				<p class="text-xs text-text-tertiary mt-1">
					{{
						t('components.contacts.integrationImportModal.configure.mailchimpApiKeyHint', {
							chevron,
						})
					}}
				</p>
			</div>
			<div>
				<label for="credentials-mailchimp-listid" class="label"
					>{{ t('components.contacts.integrationImportModal.configure.audienceListId') }}
					<span class="text-error">*</span></label
				>
				<input
					id="credentials-mailchimp-listid"
					v-model="credentials.mailchimp.listId"
					type="text"
					:placeholder="
						t('components.contacts.integrationImportModal.configure.audienceListIdPlaceholder')
					"
					class="input"
				/>
				<p class="text-xs text-text-tertiary mt-1">
					{{
						t('components.contacts.integrationImportModal.configure.audienceListIdHint', {
							chevron,
						})
					}}
				</p>
			</div>
			<div class="p-4 rounded-lg bg-bg-surface">
				<UiCheckbox
					v-model="importSuppressions"
					:label="t('components.contacts.integrationImportModal.configure.carrySuppressions')"
					:description="
						t('components.contacts.integrationImportModal.configure.carrySuppressionsHint')
					"
				/>
			</div>
		</div>

		<!-- Mandrill Config — nothing to configure: the key is an
					     environment variable. -->
		<div v-else-if="selectedIntegration === 'mandrill'" class="space-y-4">
			<div class="p-4 rounded-lg bg-bg-surface">
				<I18nT
					keypath="components.contacts.integrationImportModal.configure.mandrillBody"
					tag="p"
					class="text-sm text-text-secondary"
					scope="global"
				>
					<template #accountLink>
						<NuxtLink to="/dashboard/admin/delivery/migrate" class="link">{{
							t('components.contacts.integrationImportModal.configure.mandrillAccountLink')
						}}</NuxtLink>
					</template>
					<template #unsubEntry><code>unsub</code></template>
				</I18nT>
				<p class="text-xs text-text-tertiary mt-2">
					{{ t('components.contacts.integrationImportModal.configure.mandrillNote') }}
				</p>
			</div>
		</div>

		<!-- Stripe Config -->
		<div v-else-if="selectedIntegration === 'stripe'" class="space-y-4">
			<div>
				<label for="credentials-stripe-apikey" class="label"
					>{{ t('components.contacts.integrationImportModal.configure.stripeSecretKey') }}
					<span class="text-error">*</span></label
				>
				<div class="relative">
					<input
						id="credentials-stripe-apikey"
						v-model="credentials.stripe.apiKey"
						autocomplete="off"
						:type="credentials.stripe.showApiKey ? 'text' : 'password'"
						:placeholder="
							t('components.contacts.integrationImportModal.configure.stripeSecretKeyPlaceholder')
						"
						class="input pr-10 pointer-coarse:pr-12"
					/>
					<button
						type="button"
						class="absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center size-8 pointer-coarse:size-11 rounded text-text-tertiary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
						:aria-label="
							credentials.stripe.showApiKey
								? t('components.contacts.integrationImportModal.configure.hideKey')
								: t('components.contacts.integrationImportModal.configure.showKey')
						"
						:aria-pressed="credentials.stripe.showApiKey"
						:aria-controls="'credentials-stripe-apikey'"
						@click="credentials.stripe.showApiKey = !credentials.stripe.showApiKey"
					>
						<EyeIcon v-if="!credentials.stripe.showApiKey" class="w-4 h-4" />
						<EyeOffIcon v-else class="w-4 h-4" />
					</button>
				</div>
				<p class="text-xs text-text-tertiary mt-1">
					{{
						t('components.contacts.integrationImportModal.configure.stripeApiKeyHint', {
							chevron,
						})
					}}
				</p>
			</div>
			<div class="p-4 rounded-lg bg-warning-subtle border border-warning/20">
				<div class="flex items-start gap-3">
					<CircleWarningIcon class="w-5 h-5 text-warning shrink-0 mt-0.5" />
					<div>
						<p class="text-sm text-warning font-medium">
							{{ t('components.contacts.integrationImportModal.configure.restrictedKeyTitle') }}
						</p>
						<p class="text-xs text-warning/80 mt-1">
							{{ t('components.contacts.integrationImportModal.configure.restrictedKeyBody') }}
						</p>
					</div>
				</div>
			</div>
		</div>

		<!-- Handle Duplicates (contact imports only) -->
		<div v-if="selectedIntegration !== 'mandrill'" class="mt-6 p-4 rounded-lg bg-bg-surface">
			<h4 :id="`${fieldId}-duplicates`" class="text-sm font-medium text-text-primary mb-3">
				{{ t('components.contacts.integrationImportModal.configure.handleDuplicates') }}
			</h4>
			<div
				role="radiogroup"
				:aria-labelledby="`${fieldId}-duplicates`"
				class="flex flex-wrap gap-x-4 gap-y-2"
			>
				<label class="flex items-center gap-2 cursor-pointer pointer-coarse:min-h-11">
					<input v-model="handleDuplicates" type="radio" value="skip" class="w-4 h-4 text-brand" />
					<span class="text-sm text-text-secondary">{{
						t('components.contacts.integrationImportModal.configure.skipDuplicates')
					}}</span>
				</label>
				<label class="flex items-center gap-2 cursor-pointer pointer-coarse:min-h-11">
					<input
						v-model="handleDuplicates"
						type="radio"
						value="update"
						class="w-4 h-4 text-brand"
					/>
					<span class="text-sm text-text-secondary">{{
						t('components.contacts.integrationImportModal.configure.updateExisting')
					}}</span>
				</label>
			</div>
		</div>

		<!-- Add to Topic -->
		<div
			v-if="availableLists.length > 0 && selectedIntegration !== 'mandrill'"
			class="mt-4 p-4 rounded-lg bg-bg-surface"
		>
			<label :for="`${fieldId}-topic`" class="block text-sm font-medium text-text-primary mb-3">
				{{ t('components.contacts.integrationImportModal.configure.addToTopic') }}
			</label>
			<select
				:id="`${fieldId}-topic`"
				:value="selectedTopicId ?? ''"
				class="input w-full"
				@change="selectedTopicId = ($event.target as HTMLSelectElement).value || null"
			>
				<option value="">{{ t('common.none') }}</option>
				<option v-for="list in availableLists" :key="list._id" :value="list._id">
					{{ list.name }}
				</option>
			</select>
			<p class="text-xs text-text-tertiary mt-2">
				{{ t('components.contacts.integrationImportModal.configure.addToTopicHint') }}
			</p>
		</div>

		<!-- Field Mapping Info -->
		<div v-if="selectedIntegration !== 'mandrill'" class="mt-4 p-4 rounded-lg bg-bg-surface">
			<h4 class="text-sm font-medium text-text-primary mb-2">
				{{ t('components.contacts.integrationImportModal.configure.fieldMapping') }}
			</h4>
			<ul class="text-sm text-text-secondary space-y-1">
				<template v-if="selectedIntegration === 'mailchimp'">
					<li>
						{{
							t('components.contacts.integrationImportModal.fieldMapping.mailchimpEmail', {
								chevron,
							})
						}}
					</li>
					<li>
						{{
							t('components.contacts.integrationImportModal.fieldMapping.mailchimpFirstName', {
								chevron,
							})
						}}
					</li>
					<li>
						{{
							t('components.contacts.integrationImportModal.fieldMapping.mailchimpLastName', {
								chevron,
							})
						}}
					</li>
				</template>
				<template v-else-if="selectedIntegration === 'stripe'">
					<li>
						{{
							t('components.contacts.integrationImportModal.fieldMapping.stripeEmail', {
								chevron,
							})
						}}
					</li>
					<li>
						{{
							t('components.contacts.integrationImportModal.fieldMapping.stripeName', {
								chevron,
							})
						}}
					</li>
				</template>
			</ul>
		</div>
	</div>
</template>
