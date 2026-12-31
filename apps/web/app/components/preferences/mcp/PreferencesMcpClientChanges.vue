<script setup lang="ts">
/**
 * What one AI client changed in the member's mail in the last 30 days, and
 * taking it back: one change, or everything of the last hour or day.
 */
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { MCP_TOOL_LABEL_KEYS } from '~/utils/mcpToolLabels';

const props = defineProps<{ clientId: Id<'mcpClients'>; clientLabel: string }>();

const { t, locale } = useI18n();
const { showToast } = useToast();

const KEY = 'components.preferences.mcpClientChanges';
const HOUR_MS = 60 * 60 * 1000;
const SPAN_MS = { hour: HOUR_MS, day: 24 * HOUR_MS } as const;
type Span = keyof typeof SPAN_MS;

const { data, error, refetch } = useConvexQuery(api.mcp.undo.list, () => ({
	clientId: props.clientId,
}));
const rows = computed(() => data.value ?? []);

const undoOperation = useBackendOperation(api.mcp.undo.undo, {
	label: () => t(`${KEY}.undoOperation`),
});
const undoSinceOperation = useBackendOperation(api.mcp.undo.undoSince, {
	label: () => t(`${KEY}.undoSinceOperation`),
});

const busyId = ref<Id<'mcpOperations'> | null>(null);

async function undo(operationId: Id<'mcpOperations'>) {
	busyId.value = operationId;
	try {
		const outcome = await undoOperation.run({ operationId });
		if (!outcome.ok) return;
		const { restored, total } = outcome.result;
		if (restored < total) showToast(t(`${KEY}.partial`, { restored, total }), 'info');
	} finally {
		busyId.value = null;
	}
}

const spanToUndo = ref<Span | null>(null);
const isUndoingSpan = ref(false);

async function confirmUndoSince() {
	const span = spanToUndo.value;
	if (!span) return;
	isUndoingSpan.value = true;
	try {
		const outcome = await undoSinceOperation.run({
			clientId: props.clientId,
			since: Date.now() - SPAN_MS[span],
		});
		if (outcome.ok) showToast(t(`${KEY}.undoing`), 'success');
	} finally {
		isUndoingSpan.value = false;
		spanToUndo.value = null;
	}
}

function formatTime(ts: number) {
	return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(
		ts
	);
}
</script>

<template>
	<UiQueryBoundary v-if="error" :error="error" @retry="refetch" />
	<section v-else-if="rows.length > 0" class="rounded-lg bg-bg-surface">
		<header class="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
			<h3 class="text-sm font-medium">{{ t(`${KEY}.heading`) }}</h3>
			<div class="flex flex-wrap gap-1">
				<UiButton variant="ghost" size="sm" type="button" @click="spanToUndo = 'hour'">
					{{ t(`${KEY}.undoHour`) }}
				</UiButton>
				<UiButton variant="ghost" size="sm" type="button" @click="spanToUndo = 'day'">
					{{ t(`${KEY}.undoDay`) }}
				</UiButton>
			</div>
		</header>
		<ul
			class="max-h-72 divide-y divide-border-subtle overflow-y-auto border-t border-border-subtle"
		>
			<li
				v-for="row in rows"
				:key="row._id"
				class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs"
			>
				<p class="flex min-w-0 flex-wrap items-baseline gap-x-2">
					<span class="text-text-tertiary tabular-nums">{{ formatTime(row.at) }}</span>
					<span class="font-medium">{{ t(MCP_TOOL_LABEL_KEYS[row.tool]) }}</span>
					<span class="text-text-secondary">{{
						t(`${KEY}.conversations`, { count: row.threadCount }, row.threadCount)
					}}</span>
				</p>
				<span v-if="row.undoneAt !== undefined" class="shrink-0 text-text-tertiary">{{
					row.isPartial ? t(`${KEY}.partlyUndone`) : t(`${KEY}.undone`)
				}}</span>
				<UiButton
					v-else
					variant="ghost"
					size="sm"
					type="button"
					class="shrink-0"
					:loading="busyId === row._id"
					:disabled="busyId !== null"
					:aria-label="
						t(`${KEY}.undoNamed`, {
							change: t(MCP_TOOL_LABEL_KEYS[row.tool]),
							time: formatTime(row.at),
						})
					"
					@click="undo(row._id)"
				>
					{{ t(`${KEY}.undo`) }}
				</UiButton>
			</li>
		</ul>
		<UiConfirmationDialog
			:open="spanToUndo !== null"
			:title="
				spanToUndo === 'day'
					? t(`${KEY}.undoDayTitle`, { name: clientLabel })
					: t(`${KEY}.undoHourTitle`, { name: clientLabel })
			"
			:description="t(`${KEY}.undoSinceDescription`)"
			:confirm-text="t(`${KEY}.undoSinceConfirm`)"
			:is-loading="isUndoingSpan"
			@update:open="(v: boolean) => !v && (spanToUndo = null)"
			@confirm="confirmUndoSince"
		/>
	</section>
</template>
