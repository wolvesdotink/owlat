<script setup lang="ts">
import type { Id } from '@owlat/api/dataModel';
import type { McpClient } from '~/composables/useMcpClients';
import type { McpClientSettings } from '~/utils/mcpClientPermissions';
import { CheckIcon, CopyIcon, PlusIcon } from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';

const { t } = useI18n();

useHead({ title: () => t('dashboard.preferences.aiClients.pageTitle') });

definePageMeta({
	layout: 'preferences',
	middleware: 'auth',
});

const {
	clients,
	isLoading,
	error,
	refetch,
	serverUrl,
	create,
	update,
	setPaused,
	pauseAll,
	revoke,
} = useMcpClients();
const {
	pending,
	isLoading: isPendingLoading,
	error: pendingError,
	refetch: refetchPending,
	busyId,
	notices,
	approve,
	reject,
} = useMcpPendingActions();
const { copy, copiedKey } = useCopyToClipboard();

// The quiet "nothing is waiting" line (and its first load) sits below the
// setup card; anything that still needs an answer, or a read that failed,
// moves above it.
const approvalsLead = computed(
	() => !isPendingLoading.value && (!!pendingError.value || pending.value.length > 0)
);

// The dialog that connects a new client, or changes the one it was opened for.
const isDialogOpen = ref(false);
const clientToEdit = ref<McpClient | null>(null);
const isSaving = ref(false);
const reveal = ref<{ token: string; label: string } | null>(null);

function openDialog(client: McpClient | null) {
	clientToEdit.value = client;
	isDialogOpen.value = true;
}

async function handleSubmit(settings: McpClientSettings) {
	isSaving.value = true;
	try {
		if (clientToEdit.value) {
			const outcome = await update(clientToEdit.value, settings);
			if (outcome.ok) isDialogOpen.value = false;
			return;
		}
		const outcome = await create(settings);
		if (!outcome.ok) return;
		isDialogOpen.value = false;
		reveal.value = { token: outcome.result.token, label: settings.label };
	} finally {
		isSaving.value = false;
	}
}

const pausingId = ref<Id<'mcpClients'> | null>(null);

async function handleSetPaused(id: Id<'mcpClients'>, isPaused: boolean) {
	pausingId.value = id;
	try {
		await setPaused(id, isPaused);
	} finally {
		pausingId.value = null;
	}
}

const hasRunningClient = computed(() =>
	clients.value.some(
		(client) =>
			client.revokedAt === undefined &&
			client.pausedAt === undefined &&
			(client.expiresAt === undefined || client.expiresAt > Date.now())
	)
);
const isPausingAll = ref(false);

async function handlePauseAll() {
	isPausingAll.value = true;
	try {
		await pauseAll();
	} finally {
		isPausingAll.value = false;
	}
}

const clientToRevoke = ref<Id<'mcpClients'> | null>(null);
const isRevoking = ref(false);

async function confirmRevoke() {
	const id = clientToRevoke.value;
	if (!id) return;
	isRevoking.value = true;
	try {
		await revoke(id);
	} finally {
		isRevoking.value = false;
		clientToRevoke.value = null;
	}
}
</script>

<template>
	<div>
		<header
			class="mb-6 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
		>
			<p class="text-text-secondary">{{ t('dashboard.preferences.aiClients.subheading') }}</p>
			<UiButton type="button" class="shrink-0" @click="openDialog(null)">
				<PlusIcon class="w-4 h-4 mr-1.5" />
				{{ t('dashboard.preferences.aiClients.connect') }}
			</UiButton>
		</header>

		<!-- Approvals wait on the user, so they lead the page whenever any are open. -->
		<section v-if="approvalsLead" id="approvals" class="card !p-0 mb-6">
			<header class="px-5 py-3 border-b border-border-subtle">
				<h2 class="text-base font-medium">
					{{ t('dashboard.preferences.aiClients.approvalsHeading') }}
				</h2>
			</header>
			<UiQueryBoundary v-if="pendingError" :error="pendingError" @retry="refetchPending" />
			<div v-else class="p-4 space-y-3">
				<LazyPreferencesMcpPendingActionCard
					v-for="action in pending"
					:key="action._id"
					:action="action"
					:busy="busyId === action._id"
					:notice="notices[action._id]"
					@approve="(reviewDigest) => approve(action._id, reviewDigest)"
					@reject="reject(action._id)"
				/>
			</div>
		</section>

		<section class="card !p-0 mb-6">
			<header class="px-5 py-3 border-b border-border-subtle">
				<h2 class="text-base font-medium">
					{{ t('dashboard.preferences.aiClients.serverHeading') }}
				</h2>
			</header>
			<div class="px-5 py-4 text-sm space-y-3">
				<div class="flex items-center gap-2">
					<code class="font-mono break-all flex-1 min-w-0">{{ serverUrl }}</code>
					<UiButton variant="ghost" type="button" @click="copy(serverUrl, 'mcp-server-url')">
						<component
							:is="copiedKey === 'mcp-server-url' ? CheckIcon : CopyIcon"
							class="w-4 h-4 mr-1.5"
						/>
						{{ copiedKey === 'mcp-server-url' ? t('common.copied') : t('common.copy') }}
					</UiButton>
				</div>
				<p class="text-text-secondary">{{ t('dashboard.preferences.aiClients.accessNote') }}</p>
			</div>
		</section>

		<section v-if="!approvalsLead" id="approvals" class="card !p-0 mb-6">
			<header class="px-5 py-3 border-b border-border-subtle">
				<h2 class="text-base font-medium">
					{{ t('dashboard.preferences.aiClients.approvalsHeading') }}
				</h2>
			</header>
			<div v-if="isPendingLoading" class="p-8 flex justify-center">
				<SpinnerIcon class="w-5 h-5 text-text-tertiary" />
			</div>
			<p v-else class="px-5 py-4 text-sm text-text-secondary">
				{{ t('dashboard.preferences.aiClients.approvalsEmpty') }}
			</p>
		</section>

		<section class="card !p-0">
			<header
				class="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-b border-border-subtle"
			>
				<h2 class="text-base font-medium">
					{{ t('dashboard.preferences.aiClients.clientsHeading') }}
				</h2>
				<UiButton
					v-if="hasRunningClient"
					variant="ghost"
					size="sm"
					type="button"
					:loading="isPausingAll"
					@click="handlePauseAll"
				>
					{{ t('dashboard.preferences.aiClients.pauseAll') }}
				</UiButton>
			</header>
			<div v-if="isLoading" class="p-8 flex justify-center">
				<SpinnerIcon class="w-5 h-5 text-text-tertiary" />
			</div>
			<UiQueryBoundary v-else-if="error" :error="error" @retry="refetch" />
			<div v-else-if="clients.length === 0" class="p-8 text-center text-text-secondary">
				{{ t('dashboard.preferences.aiClients.empty') }}
			</div>
			<ul v-else class="divide-y divide-border-subtle">
				<PreferencesMcpClientRow
					v-for="client in clients"
					:key="client._id"
					:client="client"
					:busy="pausingId === client._id"
					@edit="openDialog(client)"
					@set-paused="(isPaused) => handleSetPaused(client._id, isPaused)"
					@revoke="clientToRevoke = client._id"
				/>
			</ul>
		</section>

		<LazyPreferencesMcpClientDialog
			v-if="isDialogOpen"
			:busy="isSaving"
			:client="clientToEdit"
			@cancel="isDialogOpen = false"
			@submit="handleSubmit"
		/>

		<PreferencesMcpClientTokenReveal
			:open="reveal !== null"
			:token="reveal?.token ?? null"
			:label="reveal?.label ?? null"
			:server-url="serverUrl"
			@update:open="(v: boolean) => !v && (reveal = null)"
		/>

		<UiConfirmationDialog
			:open="!!clientToRevoke"
			variant="danger"
			:title="t('dashboard.preferences.aiClients.revokeDialogTitle')"
			:description="t('dashboard.preferences.aiClients.revokeDialogDescription')"
			:confirm-text="t('dashboard.preferences.aiClients.revoke')"
			:is-loading="isRevoking"
			@update:open="(v: boolean) => !v && (clientToRevoke = null)"
			@confirm="confirmRevoke"
		/>
	</div>
</template>
