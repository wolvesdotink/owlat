<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { EditorBlock } from '@owlat/email-builder';
import { isValidEmail } from '@owlat/shared';
import {
	exampleAsPreviewText,
	type DataVariableExampleValue,
} from '@owlat/shared/dataVariableExamples';
import { formatLanguageLabel, languageOptions } from '~/data/languageOptions';
import { stableRowKey } from '~/utils/stableRowKey';
import {
	CircleCheckIcon,
	CircleWarningIcon,
	MailIcon,
	PaperPlaneIcon,
	PlusIcon,
	TrashIcon,
	UserIcon,
	VariableIcon,
} from '@coolicons/vue';

interface Props {
	open: boolean;
	/**
	 * The editor's canvas, unsaved edits included. The server renders the test
	 * from it the way a send renders the saved email.
	 */
	blocks: EditorBlock[];
	subject: string;
	/** Omitted, the server takes the email's stored preview text. */
	previewText?: string;
	/**
	 * Light only or with dark styles, as the editor has it (`null` follows the
	 * brand kit). Omitted, the server takes the email's stored choice.
	 */
	isLightOnly?: boolean | null;
	/** The author's own text/plain body ('' sends the generated one). */
	plainTextOverride?: string;
	templateId?: Id<'emailTemplates'> | null;
	/** The languages the email has, its default included; a second one shows the picker. */
	languages?: string[];
	defaultLanguage?: string;
	variables?: Array<{ key: string; label?: string }>;
	/** Values set in the editor's preview, by variable: what the form starts from. */
	variableValues?: Record<string, string>;
	/**
	 * A transactional email's data variables. Each starts at its example value,
	 * the sample data the editor preview shows, so the test reads like a real
	 * email; one without an example starts empty.
	 */
	dataVariableSchema?: Array<{ key: string; type: string; example?: DataVariableExampleValue }>;
	/**
	 * The sender the email itself goes out from, when the caller resolves one
	 * (a transactional email's template, transactional or default sender), so
	 * the test arrives from the same address. Without it, the default sender.
	 */
	sender?: { email: string; name: string | null } | null;
	/** A transactional email: the server sends the test from its resolved sender. */
	transactionalEmailId?: Id<'transactionalEmails'> | null;
}

const props = withDefaults(defineProps<Props>(), {
	// Without this, Vue turns an omitted boolean prop into `false`, a choice.
	isLightOnly: undefined,
	languages: () => [],
	defaultLanguage: 'en',
	variables: () => [],
	variableValues: () => ({}),
	dataVariableSchema: () => [],
});

const emit = defineEmits<{
	'update:open': [value: boolean];
}>();

const { t } = useI18n();
const { showToast } = useToast();
const convex = useConvex();

// Form state. Each address is a row object so the list can be keyed by row,
// not by index (removing a row must not hand its input to the next one).
interface TestEmailRow {
	address: string;
}
const testEmails = ref<TestEmailRow[]>([{ address: '' }]);
const sampleData = ref<Record<string, string>>({
	firstName: 'Test',
	lastName: 'User',
	email: '',
});
const dataVariableValues = ref<Record<string, string>>({});
/** The translation to test; undefined is the default version. */
const language = ref<string | undefined>(undefined);
const translatedLanguages = computed(() =>
	props.languages.filter((code) => code !== props.defaultLanguage)
);
const languageName = (code: string) => {
	const option = languageOptions.find((entry) => entry.value === code);
	return option ? formatLanguageLabel({ ...option, label: t(option.label) }) : code;
};

// Sending state
const isSending = ref(false);
const sendResult = ref<{ success: boolean; message: string } | null>(null);

// Instance settings for from email
const { data: orgSettings } = useOrganizationQuery(api.workspaces.settings.get);

// Verified domains for the organization
const { data: domains } = useOrganizationQuery(api.domains.domains.listByOrganization);

// Computed: from email options
const fromEmail = computed(() => {
	if (props.sender?.email) return props.sender.email;
	// Use organization default if available
	if (orgSettings.value?.defaultFromEmail) {
		return orgSettings.value.defaultFromEmail;
	}
	// Fall back to first verified domain
	const verifiedDomain = domains.value?.find((d) => d.status === 'verified');
	if (verifiedDomain) {
		return `noreply@${verifiedDomain.domain}`;
	}
	return '';
});

const fromName = computed(() =>
	props.sender?.email ? props.sender.name || '' : orgSettings.value?.defaultFromName || ''
);

/** A row with something typed in it that is not an address. */
const isInvalidRow = (row: TestEmailRow) => !!row.address.trim() && !isValidEmail(row.address);

// Computed: check if we can send (have a verified domain). Every filled row must
// be an address: sending to the valid ones and dropping a typo silently would
// report success while one recipient never got the test.
const canSend = computed(() => {
	const hasVerifiedDomain = domains.value?.some((d) => d.status === 'verified');
	const hasValidEmails = testEmails.value.some((row) => isValidEmail(row.address));
	const hasInvalidEmails = testEmails.value.some(isInvalidRow);
	return hasVerifiedDomain && hasValidEmails && !hasInvalidEmails && fromEmail.value;
});

const headingId = useId();
const subtitleId = useId();
const sendToId = useId();
const languageId = useId();
const sampleDataId = useId();
const dataVariablesId = useId();
const errorIdFor = (index: number) => `${sendToId}-error-${index}`;

const noVerifiedDomain = computed(() => !domains.value?.some((d) => d.status === 'verified'));

// Add email field
const addEmailField = () => {
	if (testEmails.value.length < 5) {
		testEmails.value.push({ address: '' });
	}
};

// Remove email field
const removeEmailField = (index: number) => {
	if (testEmails.value.length > 1) {
		testEmails.value.splice(index, 1);
	}
};

// Handle send
const handleSend = async () => {
	if (!canSend.value || isSending.value || !convex) return;

	const validEmails = testEmails.value
		.map((row) => row.address)
		.filter((address) => isValidEmail(address))
		.map((address) => address.trim());
	if (validEmails.length === 0) {
		showToast(t('components.sendTestEmailModal.noValidEmail'), 'error');
		return;
	}

	isSending.value = true;
	sendResult.value = null;

	try {
		// Use the first test email as the sample email if not set
		const finalSampleData = {
			...sampleData.value,
			email: sampleData.value['email'] || validEmails[0],
		};

		// Collect non-empty data variable values. A name typed in the preview can be
		// anything, and one the backend cannot take as a key would refuse the test.
		const nonEmptyDataVars: Record<string, string> = {};
		for (const [key, val] of Object.entries(dataVariableValues.value)) {
			if (val && /^[a-zA-Z0-9]\w*$/.test(key)) nonEmptyDataVars[key] = val;
		}

		const result = await convex.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
			templateId: props.templateId || undefined,
			content: JSON.stringify(props.blocks),
			subject: props.subject,
			previewText: props.previewText,
			isLightOnly: props.isLightOnly,
			plainTextOverride: props.plainTextOverride,
			language: language.value,
			testEmails: validEmails,
			fromEmail: fromEmail.value,
			fromName: fromName.value || undefined,
			sampleData: finalSampleData,
			dataVariables: Object.keys(nonEmptyDataVars).length > 0 ? nonEmptyDataVars : undefined,
			transactionalEmailId: props.transactionalEmailId || undefined,
		});

		sendResult.value = {
			success: true,
			message: result.message,
		};

		showToast(result.message, 'success');

		// Close modal after short delay on success
		setTimeout(() => {
			close();
		}, 1500);
	} catch (error) {
		const message =
			error instanceof Error ? error.message : t('components.sendTestEmailModal.queueFailed');
		sendResult.value = {
			success: false,
			message,
		};
		showToast(message, 'error');
	} finally {
		isSending.value = false;
	}
};

// Close modal
const close = () => {
	emit('update:open', false);
	// Reset state after animation
	setTimeout(() => {
		sendResult.value = null;
	}, 300);
};

// Reset form when modal opens
watch(
	() => props.open,
	(isOpen) => {
		if (isOpen) {
			testEmails.value = [{ address: '' }];
			language.value = undefined;
			const { firstName, lastName, email, ...vars } = props.variableValues;
			sampleData.value = {
				firstName: firstName || 'Test',
				lastName: lastName || 'User',
				email: email || '',
			};
			for (const { key, example } of props.dataVariableSchema) {
				vars[key] =
					props.variableValues[key] ?? (example !== undefined ? exampleAsPreviewText(example) : '');
			}
			dataVariableValues.value = vars;
			sendResult.value = null;
		}
	}
);
</script>

<template>
	<UiModal
		:open="open"
		size="lg"
		:labelled-by="headingId"
		:described-by="subtitleId"
		@update:open="
			(v) => {
				if (!v) close();
			}
		"
	>
		<!-- Header -->
		<div class="flex items-center gap-3 mb-6">
			<UiIconBox :icon="PaperPlaneIcon" size="sm" variant="brand" rounded="lg" />
			<div>
				<h2 :id="headingId" class="text-lg font-medium text-text-primary">
					{{ t('components.sendTestEmailModal.title') }}
				</h2>
				<p :id="subtitleId" class="text-sm text-text-secondary">
					{{ t('components.sendTestEmailModal.subtitle') }}
				</p>
			</div>
		</div>

		<!-- Content -->
		<div class="space-y-6">
			<!-- No verified domain warning -->
			<div v-if="noVerifiedDomain" class="flex items-start gap-3 p-4 bg-warning-subtle rounded-lg">
				<CircleWarningIcon class="w-5 h-5 text-warning flex-shrink-0 mt-0.5" />
				<div>
					<p class="font-medium text-warning">
						{{ t('components.sendTestEmailModal.noVerifiedDomainTitle') }}
					</p>
					<p class="text-sm text-text-secondary mt-1">
						{{ t('components.sendTestEmailModal.noVerifiedDomainBody') }}
					</p>
				</div>
			</div>

			<!-- From info -->
			<div v-if="fromEmail" class="flex items-center gap-3 p-3 bg-bg-surface rounded-lg">
				<MailIcon class="w-4 h-4 text-text-tertiary" />
				<div class="text-sm">
					<I18nT
						keypath="components.sendTestEmailModal.from"
						tag="span"
						scope="global"
						class="text-text-secondary"
					>
						<template #sender>
							<span class="text-text-primary">
								{{ fromName ? `${fromName} <${fromEmail}>` : fromEmail }}
							</span>
						</template>
					</I18nT>
				</div>
			</div>

			<!-- Test emails -->
			<div class="space-y-3" role="group" :aria-labelledby="sendToId">
				<p :id="sendToId" class="block text-sm font-medium text-text-primary">
					{{ t('components.sendTestEmailModal.sendToLabel') }}
				</p>
				<div class="space-y-2">
					<div v-for="(row, index) in testEmails" :key="stableRowKey(row)">
						<div class="flex items-center gap-2">
							<div class="relative flex-1">
								<input
									v-model="row.address"
									type="email"
									:placeholder="t('components.sendTestEmailModal.emailPlaceholder')"
									:aria-label="t('components.sendTestEmailModal.recipientLabel', { n: index + 1 })"
									:aria-invalid="isInvalidRow(row) ? 'true' : undefined"
									:aria-describedby="isInvalidRow(row) ? errorIdFor(index) : undefined"
									class="input pl-10"
									:class="{ 'input-error': isInvalidRow(row) }"
								/>
								<MailIcon
									class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-tertiary"
									aria-hidden="true"
								/>
							</div>
							<UiTooltip
								v-if="testEmails.length > 1"
								:text="t('components.sendTestEmailModal.removeRecipient', { n: index + 1 })"
							>
								<UiButton
									variant="ghost"
									size="sm"
									:aria-label="t('components.sendTestEmailModal.removeRecipient', { n: index + 1 })"
									@click="removeEmailField(index)"
								>
									<TrashIcon class="w-4 h-4" />
								</UiButton>
							</UiTooltip>
						</div>
						<p v-if="isInvalidRow(row)" :id="errorIdFor(index)" class="mt-1 text-xs text-error">
							{{ t('shared.useFormValidation.rules.email') }}
						</p>
					</div>
				</div>
				<button
					v-if="testEmails.length < 5"
					type="button"
					class="flex items-center gap-2 text-sm text-brand hover:text-brand-hover transition-colors"
					@click="addEmailField"
				>
					<PlusIcon class="w-4 h-4" />
					{{ t('components.sendTestEmailModal.addAnother') }}
				</button>
			</div>

			<div v-if="translatedLanguages.length > 0">
				<label :for="languageId" class="label">
					{{ t('components.campaigns.testEmailModal.languageLabel') }}
				</label>
				<select :id="languageId" v-model="language" class="input mt-1.5" :disabled="isSending">
					<option :value="undefined">
						{{
							t('components.campaigns.testEmailModal.languageDefault', {
								language: languageName(defaultLanguage),
							})
						}}
					</option>
					<option v-for="code in translatedLanguages" :key="code" :value="code">
						{{ languageName(code) }}
					</option>
				</select>
			</div>

			<!-- Sample data for personalization -->
			<div
				v-if="variables.length > 0"
				class="space-y-3"
				role="group"
				:aria-labelledby="sampleDataId"
			>
				<p :id="sampleDataId" class="block text-sm font-medium text-text-primary">
					{{ t('components.sendTestEmailModal.sampleDataLabel') }}
				</p>
				<p class="text-xs text-text-secondary">
					<I18nT keypath="components.sendTestEmailModal.sampleDataHelp" tag="span" scope="global">
						<template #variables><span v-pre>{{...}}</span></template>
					</I18nT>
				</p>
				<div class="grid grid-cols-2 gap-3">
					<div class="relative">
						<input
							v-model="sampleData['firstName']"
							type="text"
							:placeholder="t('components.sendTestEmailModal.firstNamePlaceholder')"
							:aria-label="t('components.sendTestEmailModal.firstNamePlaceholder')"
							class="input input-sm pl-10"
						/>
						<UserIcon class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-tertiary" />
					</div>
					<div>
						<input
							v-model="sampleData['lastName']"
							type="text"
							:placeholder="t('components.sendTestEmailModal.lastNamePlaceholder')"
							:aria-label="t('components.sendTestEmailModal.lastNamePlaceholder')"
							class="input input-sm"
						/>
					</div>
				</div>
			</div>

			<!-- Custom data variables -->
			<div
				v-if="dataVariableSchema.length > 0"
				class="space-y-3"
				role="group"
				:aria-labelledby="dataVariablesId"
			>
				<p :id="dataVariablesId" class="block text-sm font-medium text-text-primary">
					{{ t('components.sendTestEmailModal.dataVariablesLabel') }}
				</p>
				<p class="text-xs text-text-secondary">
					{{ t('components.sendTestEmailModal.dataVariablesHelp') }}
				</p>
				<div class="grid grid-cols-2 gap-3">
					<div v-for="variable in dataVariableSchema" :key="variable.key" class="relative">
						<input
							v-model="dataVariableValues[variable.key]"
							type="text"
							:placeholder="variable.key"
							:aria-label="variable.key"
							class="input input-sm pl-10"
						/>
						<VariableIcon
							class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-tertiary"
						/>
					</div>
				</div>
			</div>

			<!-- Result message -->
			<Transition name="fade">
				<div
					v-if="sendResult"
					class="flex items-center gap-3 p-4 rounded-lg"
					:class="sendResult.success ? 'bg-success-subtle' : 'bg-error-subtle'"
				>
					<CircleCheckIcon v-if="sendResult.success" class="w-5 h-5 text-success flex-shrink-0" />
					<CircleWarningIcon v-else class="w-5 h-5 text-error flex-shrink-0" />
					<p class="text-sm" :class="sendResult.success ? 'text-success' : 'text-error'">
						{{ sendResult.message }}
					</p>
				</div>
			</Transition>
		</div>

		<template #footer>
			<UiButton variant="ghost" @click="close">{{ t('common.cancel') }}</UiButton>
			<UiButton :disabled="!canSend || isSending" @click="handleSend">
				<template #iconLeft>
					<UiSpinner v-if="isSending" size="xs" tone="inverse" />
					<PaperPlaneIcon v-else class="w-4 h-4" />
				</template>
				<span>{{
					isSending
						? t('components.sendTestEmailModal.queueing')
						: t('components.sendTestEmailModal.queueTest')
				}}</span>
			</UiButton>
		</template>
	</UiModal>
</template>

<style scoped>
/* Fade transition for result */
.fade-enter-active,
.fade-leave-active {
	transition: opacity var(--motion-moderate) var(--ease-spring);
}

.fade-enter-from,
.fade-leave-to {
	opacity: 0;
}
</style>
