<script setup lang="ts">
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { McpClient } from '~/composables/useMcpClients';
import {
	dateInputValue,
	endOfDateInput,
	mcpChoiceOf,
	mcpPermissionsOf,
	type McpClientSettings,
} from '~/utils/mcpClientPermissions';

/** Connects a new client, or changes `client` when one is given. */
const props = defineProps<{ busy: boolean; client?: McpClient | null }>();

const emit = defineEmits<{
	(e: 'cancel'): void;
	(e: 'submit', value: McpClientSettings): void;
}>();

const { t } = useI18n();
const { isEnabled } = useFeatureFlag();
const isUnattendedAllowed = computed(() => isEnabled('mail.mcpUnattended'));

const KEY = 'components.preferences.mcpClientDialog';

// The same list as the mailbox switcher: a client can only be pointed at
// mailboxes the member already reads in Postbox.
const {
	data: mailboxData,
	isLoading,
	error: mailboxError,
	refetch: refetchMailboxes,
} = useConvexQuery(api.mail.mailbox.queries.accessible, () => ({}));
const mailboxes = computed(() => mailboxData.value ?? []);

const label = ref(props.client?.label ?? '');
const selected = ref<Id<'mailboxes'>[]>(
	(props.client?.mailboxes ?? [])
		.filter((mailbox) => mailbox.isAvailable)
		.map((mailbox) => mailbox.mailboxId)
);
// A new client only reads unless the member chooses otherwise.
const choice = ref(
	mcpChoiceOf(
		{
			scopes: props.client?.scopes ?? ['postbox:read'],
			unattendedScopes: props.client?.unattendedScopes ?? [],
		},
		isUnattendedAllowed.value
	)
);

const initialEndDate =
	props.client?.expiresAt !== undefined ? dateInputValue(props.client.expiresAt) : '';
const endDate = ref(initialEndDate);
const today = dateInputValue(Date.now());
const isEndDateOpen = computed(
	() => endDate.value === '' || endDate.value === initialEndDate || endDate.value >= today
);

watch(
	mailboxes,
	(rows) => {
		// One mailbox: nothing to choose, so it is chosen.
		if (rows.length === 1 && selected.value.length === 0) selected.value = [rows[0]!.mailboxId];
	},
	{ immediate: true }
);

const canSubmit = computed(
	() =>
		label.value.trim().length > 0 && selected.value.length > 0 && isEndDateOpen.value && !props.busy
);

function onOpenChange(open: boolean) {
	if (!open) emit('cancel');
}

function submit() {
	if (!canSubmit.value) return;
	emit('submit', {
		label: label.value.trim(),
		mailboxIds: [...selected.value],
		...mcpPermissionsOf(choice.value),
		// The stored end stays exact while its day is unchanged.
		expiresAt:
			endDate.value === initialEndDate
				? (props.client?.expiresAt ?? null)
				: endOfDateInput(endDate.value),
	});
}
</script>

<template>
	<!-- Mounted by the page only while open, so the dialog is always open here. -->
	<UiModal
		:open="true"
		:title="client ? t(`${KEY}.editTitle`, { name: client.label }) : t(`${KEY}.title`)"
		size="md"
		:persistent="busy"
		initial-focus="#mcp-client-label"
		@update:open="onOpenChange"
	>
		<form id="mcp-client-form" class="space-y-5" @submit.prevent="submit">
			<div>
				<label for="mcp-client-label" class="label">{{ t(`${KEY}.nameLabel`) }}</label>
				<input
					id="mcp-client-label"
					v-model="label"
					type="text"
					maxlength="80"
					:placeholder="t(`${KEY}.namePlaceholder`)"
					class="input w-full"
				/>
			</div>
			<fieldset>
				<legend class="label">{{ t(`${KEY}.mailboxesLegend`) }}</legend>
				<p v-if="isLoading" class="text-sm text-text-tertiary">{{ t('common.loading') }}</p>
				<UiQueryBoundary v-else-if="mailboxError" :error="mailboxError" @retry="refetchMailboxes" />
				<p v-else-if="mailboxes.length === 0" class="text-sm text-text-secondary">
					{{ t(`${KEY}.noMailboxes`) }}
				</p>
				<div v-else class="space-y-2">
					<UiSelectableListItem
						v-for="mailbox in mailboxes"
						:key="mailbox.mailboxId"
						:model-value="selected"
						type="checkbox"
						:value="mailbox.mailboxId"
						:label="mailbox.label"
						:description="mailbox.label !== mailbox.address ? mailbox.address : undefined"
						@update:model-value="(value) => (selected = value as Id<'mailboxes'>[])"
					/>
				</div>
			</fieldset>
			<PreferencesMcpPermissionFields
				v-model="choice"
				:is-unattended-allowed="isUnattendedAllowed"
			/>
			<div>
				<label for="mcp-client-end" class="label">{{ t(`${KEY}.endLabel`) }}</label>
				<input
					id="mcp-client-end"
					v-model="endDate"
					type="date"
					:min="today"
					class="input w-full sm:w-auto"
					aria-describedby="mcp-client-end-hint"
				/>
				<p
					id="mcp-client-end-hint"
					class="mt-1 text-xs"
					:class="isEndDateOpen ? 'text-text-tertiary' : 'text-error'"
				>
					{{ isEndDateOpen ? t(`${KEY}.endHint`) : t(`${KEY}.endPast`) }}
				</p>
			</div>
		</form>
		<template #footer>
			<UiButton variant="ghost" type="button" :disabled="busy" @click="emit('cancel')">
				{{ t('common.cancel') }}
			</UiButton>
			<UiButton type="submit" form="mcp-client-form" :disabled="!canSubmit" :loading="busy">
				{{ client ? t(`${KEY}.save`) : t(`${KEY}.submit`) }}
			</UiButton>
		</template>
	</UiModal>
</template>
