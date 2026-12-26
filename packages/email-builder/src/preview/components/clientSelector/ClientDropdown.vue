<script setup lang="ts">
import { computed } from 'vue';
import { CheckIcon, CloseIcon } from '@coolicons/vue';
import type { EmailClient } from '../../types';
import { emailClientGroups, popularClients } from '../../data/clients';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import { formatOpenShare, openSharesSource } from '../../openShares';
import { getIcon } from './clientIcon';

const { t, locale } = useBuilderI18n();

defineProps<{
	selectedClient: EmailClient | null;
}>();

const emit = defineEmits<{
	(e: 'select', client: EmailClient | null): void;
}>();

const popularClientsList = computed(() => {
	const clients: EmailClient[] = [];
	for (const id of popularClients) {
		for (const group of emailClientGroups) {
			const client = group.clients.find((c) => c.id === id);
			if (client) {
				clients.push(client);
				break;
			}
		}
	}
	return clients;
});

function selectClient(client: EmailClient | null) {
	emit('select', client);
}
</script>

<template>
	<div class="ep-dropdown ep-dropdown-clients">
		<div class="ep-dropdown-header">
			<span>{{ t('builder.preview.clients.title') }}</span>
			<button
				v-if="selectedClient"
				type="button"
				class="ep-clear-button"
				@click="selectClient(null)"
			>
				<CloseIcon class="ep-clear-icon" aria-hidden="true" />
				{{ t('builder.preview.clients.clear') }}
			</button>
		</div>

		<!-- Popular Clients -->
		<div class="ep-dropdown-section">
			<div class="ep-dropdown-section-title">{{ t('builder.preview.clients.popular') }}</div>
			<div class="ep-client-grid">
				<!-- native-title: the full client name, for a chip whose name is truncated -->
				<button
					v-for="client in popularClientsList"
					:key="client.id"
					type="button"
					class="ep-client-chip"
					:class="{ 'ep-client-selected': selectedClient?.id === client.id }"
					:aria-pressed="selectedClient?.id === client.id"
					:title="client.name"
					@click="selectClient(client)"
				>
					<component :is="getIcon(client.icon)" class="ep-client-chip-icon" aria-hidden="true" />
					<!-- The full name: a first word alone turned "Outlook (Windows)" and
					     "Outlook.com", or both Apple Mail clients, into look-alikes. -->
					<span class="ep-client-chip-name">{{ client.name }}</span>
				</button>
			</div>
		</div>

		<!-- All Clients -->
		<div class="ep-dropdown-section">
			<div class="ep-dropdown-section-title">
				{{ t('builder.preview.clients.all') }}
			</div>
			<div v-for="group in emailClientGroups" :key="group.family" class="ep-client-group">
				<div class="ep-client-group-name">
					<component :is="getIcon(group.icon)" class="ep-client-group-icon" />
					<span class="ep-client-group-label">{{ group.name }}</span>
					<span v-if="group.openShare > 0" class="ep-client-group-share">
						{{ formatOpenShare(group.openShare, locale) }}
					</span>
				</div>
				<div class="ep-client-list">
					<button
						v-for="client in group.clients"
						:key="client.id"
						type="button"
						class="ep-client-item"
						:class="{ 'ep-client-selected': selectedClient?.id === client.id }"
						:aria-pressed="selectedClient?.id === client.id"
						@click="selectClient(client)"
					>
						<component :is="getIcon(client.icon)" class="ep-client-item-icon" />
						<span class="ep-client-item-name">{{ client.name }}</span>
						<CheckIcon v-if="selectedClient?.id === client.id" class="ep-client-check" />
					</button>
				</div>
			</div>
			<p class="ep-client-share-note">
				{{ t('builder.preview.clients.openShare', openSharesSource(locale)) }}
			</p>
		</div>
	</div>
</template>

<!-- The dropdown frame and list rows are shared with DeviceDropdown. -->
<style scoped src="./dropdown.css"></style>

<style scoped>
.ep-dropdown-clients {
	min-width: 320px;
}

.ep-clear-button {
	display: flex;
	align-items: center;
	gap: 4px;
	padding: 4px 8px;
	background: transparent;
	border: none;
	border-radius: 4px;
	color: var(--ep-text-tertiary);
	font-size: 11px;
	font-weight: 500;
	cursor: pointer;
	text-transform: none;
	letter-spacing: normal;
}

.ep-clear-button:hover {
	background: var(--ep-bg-surface);
	color: var(--ep-text-secondary);
}

.ep-clear-icon {
	width: 12px;
	height: 12px;
}

/* Client Grid (Popular) */
.ep-client-grid {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}

.ep-client-chip {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 6px 10px;
	background: var(--ep-bg-surface);
	border: 1px solid var(--ep-border-subtle);
	border-radius: 6px;
	color: var(--ep-text-secondary);
	font-size: 12px;
	cursor: pointer;
	transition-property: color, background-color, border-color;
	transition-duration: var(--motion-fast, 80ms);
	transition-timing-function: var(--ease-spring, cubic-bezier(0.25, 1, 0.5, 1));
}

.ep-client-chip {
	max-width: 100%;
	min-width: 0;
}

.ep-client-chip-name {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.ep-client-chip:hover {
	background: var(--ep-bg-surface-hover);
	color: var(--ep-text-primary);
}

.ep-client-chip.ep-client-selected {
	background: var(--ep-brand-subtle);
	border-color: var(--ep-brand-dim);
	color: var(--ep-brand);
}

.ep-client-chip-icon {
	width: 14px;
	height: 14px;
}

/* Client Group */
.ep-client-group {
	margin-bottom: 12px;
}

.ep-client-group:last-child {
	margin-bottom: 0;
}

.ep-client-group-name {
	display: flex;
	align-items: center;
	gap: 6px;
	margin-bottom: 6px;
	padding: 4px 0;
	font-size: 12px;
	font-weight: 600;
	color: var(--ep-text-secondary);
}

.ep-client-group-icon {
	width: 14px;
	height: 14px;
	color: var(--ep-text-tertiary);
}

.ep-client-group-label {
	flex: 1;
}

.ep-client-group-share {
	font-size: 11px;
	font-weight: 400;
	color: var(--ep-text-tertiary);
	font-variant-numeric: tabular-nums;
}

.ep-client-share-note {
	margin: 12px 0 0;
	font-size: 11px;
	line-height: 1.4;
	color: var(--ep-text-tertiary);
}

.ep-client-item-icon {
	width: 16px;
	height: 16px;
	color: var(--ep-text-tertiary);
}
</style>
