<script setup lang="ts">
/**
 * What an AI client may do: a preset, or a choice per kind of change. Mail with
 * sign-in codes and mail that travelled encrypted are asked about on their own,
 * so no preset opens them by the way.
 */
import type { MailAgentPreset, MailAgentWriteScope } from '@owlat/shared/mailAgentScopes';
import {
	mcpPresetModes,
	mcpPresetOf,
	type McpPermissionChoice,
	type McpScopeMode,
} from '~/utils/mcpClientPermissions';

const props = defineProps<{ isUnattendedAllowed: boolean }>();
const choice = defineModel<McpPermissionChoice>({ required: true });

const { t } = useI18n();

const KEY = 'components.preferences.mcpPermissionFields';

const presets = computed(() => [
	{ value: 'readOnly', label: t(`${KEY}.readOnly`), hint: t(`${KEY}.readOnlyHint`) },
	{ value: 'assistant', label: t(`${KEY}.assistant`), hint: t(`${KEY}.assistantHint`) },
	...(props.isUnattendedAllowed
		? [
				{
					value: 'inboxManager',
					label: t(`${KEY}.inboxManager`),
					hint: t(`${KEY}.inboxManagerHint`),
				},
			]
		: []),
	{
		value: 'custom',
		label: t(`${KEY}.custom`),
		hint: props.isUnattendedAllowed ? t(`${KEY}.customSendHint`) : t(`${KEY}.customHint`),
	},
]);

// Stays on "custom" once picked, also while the choice happens to equal a preset.
const isCustom = ref(mcpPresetOf(choice.value) === null);
const selected = computed(() =>
	isCustom.value ? 'custom' : (mcpPresetOf(choice.value) ?? 'custom')
);

function pick(value: string) {
	isCustom.value = value === 'custom';
	if (value === 'custom') return;
	choice.value = { ...choice.value, modes: mcpPresetModes(value as MailAgentPreset) };
}

const scopeRows = computed(() => {
	const rows: { scope: MailAgentWriteScope; label: string; hint: string }[] = [
		{
			scope: 'postbox:organize',
			label: t(`${KEY}.scopes.organize`),
			hint: t(`${KEY}.scopes.organizeHint`),
		},
		{ scope: 'postbox:trash', label: t(`${KEY}.scopes.trash`), hint: t(`${KEY}.scopes.trashHint`) },
		{ scope: 'postbox:draft', label: t(`${KEY}.scopes.draft`), hint: t(`${KEY}.scopes.draftHint`) },
		{ scope: 'postbox:send', label: t(`${KEY}.scopes.send`), hint: t(`${KEY}.scopes.sendHint`) },
	];
	return rows.map((row) => {
		// It sends only drafts it wrote, so without drafts there is nothing to send.
		const isBlocked = row.scope === 'postbox:send' && choice.value.modes['postbox:draft'] === 'off';
		return {
			...row,
			isBlocked,
			mode: isBlocked ? ('off' as const) : choice.value.modes[row.scope],
			options: [
				{ value: 'off' as const, label: t(`${KEY}.modes.off`) },
				{ value: 'ask' as const, label: t(`${KEY}.modes.ask`) },
				...(props.isUnattendedAllowed
					? [{ value: 'unattended' as const, label: t(`${KEY}.modes.unattended`) }]
					: []),
			],
		};
	});
});

const sendsUnattended = computed(() =>
	scopeRows.value.some((row) => row.scope === 'postbox:send' && row.mode === 'unattended')
);

function setMode(scope: MailAgentWriteScope, mode: McpScopeMode | null) {
	if (!mode) return;
	choice.value = { ...choice.value, modes: { ...choice.value.modes, [scope]: mode } };
}
</script>

<template>
	<div class="space-y-5">
		<fieldset>
			<legend class="label">{{ t(`${KEY}.legend`) }}</legend>
			<div class="space-y-2">
				<UiSelectableListItem
					v-for="preset in presets"
					:key="preset.value"
					:model-value="selected"
					type="radio"
					name="mcp-client-preset"
					:value="preset.value"
					:label="preset.label"
					:description="preset.hint"
					@update:model-value="(value) => pick(value as string)"
				/>
			</div>
			<ul v-if="selected === 'custom'" class="mt-3 space-y-3" data-test="scope-modes">
				<li
					v-for="row in scopeRows"
					:key="row.scope"
					class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
				>
					<div class="min-w-0">
						<p class="text-sm font-medium">{{ row.label }}</p>
						<p class="text-xs text-text-tertiary">{{ row.hint }}</p>
					</div>
					<UiSelect
						size="sm"
						class="shrink-0 sm:w-44"
						:model-value="row.mode"
						:options="row.options"
						:disabled="row.isBlocked"
						:aria-label="row.label"
						@update:model-value="(mode) => setMode(row.scope, mode)"
					/>
				</li>
			</ul>
			<p
				v-if="selected === 'custom' && sendsUnattended"
				class="mt-3 text-xs text-warning"
				role="status"
				data-test="sends-unattended"
			>
				{{ t(`${KEY}.sendsUnattended`) }}
			</p>
			<p v-if="!isUnattendedAllowed" class="mt-2 text-xs text-text-tertiary">
				{{ t(`${KEY}.alwaysAsks`) }}
			</p>
		</fieldset>
		<fieldset>
			<legend class="label">{{ t(`${KEY}.sensitiveLegend`) }}</legend>
			<p class="mb-2 text-xs text-text-tertiary">{{ t(`${KEY}.sensitiveHint`) }}</p>
			<div class="space-y-2">
				<UiSelectableListItem
					type="checkbox"
					:model-value="choice.seesSecurityMail"
					:label="t(`${KEY}.securityMail`)"
					:description="t(`${KEY}.securityMailHint`)"
					@update:model-value="
						(value) => (choice = { ...choice, seesSecurityMail: value === true })
					"
				/>
				<UiSelectableListItem
					type="checkbox"
					:model-value="choice.seesSealedMail"
					:label="t(`${KEY}.sealedMail`)"
					:description="t(`${KEY}.sealedMailHint`)"
					@update:model-value="(value) => (choice = { ...choice, seesSealedMail: value === true })"
				/>
			</div>
		</fieldset>
	</div>
</template>
