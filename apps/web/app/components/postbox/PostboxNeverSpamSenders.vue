<script setup lang="ts">
/**
 * The senders this mailbox never sends to Spam, with a way to remove each.
 *
 * Each row is a filter that does nothing else (`neverSpamSenderOf`). They sit
 * apart from the filter list because their order changes nothing: the spam
 * verdict is settled before any filter runs. A block of the same sender beats
 * the rule, so the row says when there is one.
 */
import type { Id } from '@owlat/api/dataModel';
import {
	neverSpamSenderOf,
	type FilterAction,
	type MailFilterCondition,
} from '~/composables/postbox/usePostboxFilters';

interface FilterRow {
	_id: Id<'mailFilters'>;
	isEnabled: boolean;
	conditions: MailFilterCondition[];
	actions: FilterAction[];
}

const props = defineProps<{ mailboxId: Id<'mailboxes'>; filters: FilterRow[] }>();
const emit = defineEmits<{ remove: [id: Id<'mailFilters'>] }>();

const { t } = useI18n();
const { folders } = usePostboxFolders(computed(() => props.mailboxId));

/** Addresses "Block sender" files to Spam. */
const blocked = computed(() => {
	const spamId = folders.value.find((folder) => folder.role === 'spam')?._id;
	return props.filters.flatMap((filter) => {
		const [condition] = filter.conditions;
		const isBlock =
			filter.isEnabled &&
			filter.conditions.length === 1 &&
			condition?.field === 'from' &&
			filter.actions.some((a) => a.type === 'moveToFolder' && !!spamId && a.folderId === spamId);
		return isBlock && condition.value ? [condition.value.toLowerCase()] : [];
	});
});

const senders = computed(() =>
	props.filters.flatMap((filter) => {
		const sender = neverSpamSenderOf(filter);
		if (!sender) return [];
		const isBlocked =
			sender.scope === 'address'
				? blocked.value.includes(sender.value)
				: blocked.value.some((address) => address.endsWith(`@${sender.value}`));
		return [{ id: filter._id, ...sender, isBlocked }];
	})
);
</script>

<template>
	<section class="card !p-0 mt-6" data-testid="never-spam-senders">
		<header class="px-5 py-3 border-b border-border-subtle">
			<h2 class="text-base font-medium">{{ t('components.postbox.neverSpam.list.heading') }}</h2>
			<p class="text-xs text-text-tertiary mt-0.5">
				{{ t('components.postbox.neverSpam.onlyProven') }}
			</p>
		</header>
		<p v-if="senders.length === 0" class="p-5 text-sm text-text-secondary">
			{{ t('components.postbox.neverSpam.list.empty') }}
		</p>
		<ul v-else class="divide-y divide-border-subtle">
			<li
				v-for="sender in senders"
				:key="sender.id"
				class="px-5 py-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2"
			>
				<div class="flex-[1_1_16rem] min-w-0">
					<div class="flex flex-wrap items-center gap-2">
						<span class="font-medium text-sm break-all">{{ sender.value }}</span>
						<UiBadge v-if="sender.scope === 'domain'" variant="neutral">
							{{ t('components.postbox.neverSpam.list.wholeDomain') }}
						</UiBadge>
						<UiBadge v-if="sender.isBlocked" variant="warning">
							{{ t(`components.postbox.neverSpam.list.blocked.${sender.scope}`) }}
						</UiBadge>
					</div>
					<PostboxFilterRunControl class="mt-1" :filter-id="sender.id" can-run />
				</div>
				<UiButton
					variant="danger-ghost"
					size="sm"
					type="button"
					class="shrink-0"
					:aria-label="`${t('common.remove')}: ${sender.value}`"
					@click="emit('remove', sender.id)"
				>
					{{ t('common.remove') }}
				</UiButton>
			</li>
		</ul>
	</section>
</template>
