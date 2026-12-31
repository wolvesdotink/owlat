<script setup lang="ts">
import type { McpClient } from '~/composables/useMcpClients';

const props = defineProps<{ client: McpClient; busy: boolean }>();

const emit = defineEmits<{
	(e: 'edit'): void;
	(e: 'set-paused', isPaused: boolean): void;
	(e: 'revoke'): void;
}>();

const { t, locale } = useI18n();
const { isEnabled } = useFeatureFlag();

const KEY = 'dashboard.preferences.aiClients';
const detailsId = useId();
const isExpanded = ref(false);

const isRevoked = computed(() => props.client.revokedAt !== undefined);
const isExpired = computed(
	() => props.client.expiresAt !== undefined && props.client.expiresAt <= Date.now()
);
const isPaused = computed(() => props.client.pausedAt !== undefined);
/** One state at a time: what ends the connection says more than a pause. */
const status = computed(() => {
	if (isRevoked.value) return { label: t(`${KEY}.revoked`), variant: 'error' as const };
	if (isExpired.value) return { label: t(`${KEY}.expired`), variant: 'error' as const };
	if (isPaused.value) return { label: t(`${KEY}.paused`), variant: 'warning' as const };
	return null;
});
const isReadOnly = computed(() => props.client.access === 'read');
/** What deserves a second look, while the connection can still do it. */
const warnings = computed(() => {
	if (isRevoked.value) return [];
	const { scopes } = props.client;
	const unattended = isEnabled('mail.mcpUnattended') ? props.client.unattendedScopes : [];
	return [
		...(unattended.some((scope) => scope !== 'postbox:send') ? [t(`${KEY}.unattended`)] : []),
		...(unattended.includes('postbox:send') ? [t(`${KEY}.sendsUnattended`)] : []),
		...(scopes.includes('postbox:security-mail') ? [t(`${KEY}.seesSecurityMail`)] : []),
		...(scopes.includes('postbox:sealed-mail') ? [t(`${KEY}.seesSealedMail`)] : []),
	];
});

function formatTime(ts?: number) {
	if (!ts) return t('common.never');
	return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(
		ts
	);
}
function formatDay(ts: number) {
	return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }).format(ts);
}
</script>

<template>
	<li class="px-5 py-3">
		<div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
			<div class="min-w-0 flex-1 basis-64">
				<div class="flex flex-wrap items-center gap-2">
					<span class="font-medium break-words">{{ client.label }}</span>
					<span class="text-xs text-text-tertiary font-mono">{{ client.tokenPrefix }}…</span>
					<UiBadge v-if="status" :variant="status.variant" data-test="status">{{
						status.label
					}}</UiBadge>
					<UiBadge variant="neutral">{{
						isReadOnly ? t(`${KEY}.readOnly`) : t(`${KEY}.readWrite`)
					}}</UiBadge>
					<UiBadge v-for="warning in warnings" :key="warning" variant="warning">{{
						warning
					}}</UiBadge>
				</div>
				<p class="text-xs text-text-secondary mt-1 break-words">
					<template v-for="(mailbox, index) in client.mailboxes" :key="mailbox.mailboxId">
						<span v-if="index > 0"> · </span>
						<span v-if="mailbox.isAvailable">{{ mailbox.address }}</span>
						<span v-else class="text-text-tertiary">{{ t(`${KEY}.mailboxUnavailable`) }}</span>
					</template>
				</p>
				<p class="text-xs text-text-tertiary mt-0.5">
					{{
						t(`${KEY}.usageLine`, {
							created: formatTime(client.createdAt),
							lastUsed: formatTime(client.lastUsedAt),
						})
					}}
					<template v-if="client.expiresAt !== undefined && !isRevoked">
						·
						{{
							isExpired
								? t(`${KEY}.ended`, { date: formatDay(client.expiresAt) })
								: t(`${KEY}.ends`, { date: formatDay(client.expiresAt) })
						}}
					</template>
				</p>
			</div>
			<div class="flex flex-wrap items-center gap-1">
				<UiButton
					variant="ghost"
					type="button"
					:aria-expanded="isExpanded"
					:aria-controls="isExpanded ? detailsId : undefined"
					:aria-label="t(`${KEY}.activityNamed`, { name: client.label })"
					@click="isExpanded = !isExpanded"
				>
					{{ t(`${KEY}.activity`) }}
				</UiButton>
				<template v-if="!isRevoked">
					<UiButton
						variant="ghost"
						type="button"
						:aria-label="t(`${KEY}.editNamed`, { name: client.label })"
						@click="emit('edit')"
					>
						{{ t(`${KEY}.edit`) }}
					</UiButton>
					<UiButton
						v-if="!isExpired"
						variant="ghost"
						type="button"
						:loading="busy"
						:aria-label="
							isPaused
								? t(`${KEY}.resumeNamed`, { name: client.label })
								: t(`${KEY}.pauseNamed`, { name: client.label })
						"
						@click="emit('set-paused', !isPaused)"
					>
						{{ isPaused ? t(`${KEY}.resume`) : t(`${KEY}.pause`) }}
					</UiButton>
					<UiButton
						variant="danger-ghost"
						type="button"
						:aria-label="t(`${KEY}.revokeNamed`, { name: client.label })"
						@click="emit('revoke')"
					>
						{{ t(`${KEY}.revoke`) }}
					</UiButton>
				</template>
			</div>
		</div>
		<div v-if="isExpanded" :id="detailsId" class="mt-3 space-y-3">
			<LazyPreferencesMcpClientChanges :client-id="client._id" :client-label="client.label" />
			<LazyPreferencesMcpClientActivity :client-id="client._id" />
		</div>
	</li>
</template>
