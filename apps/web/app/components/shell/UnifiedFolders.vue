<script setup lang="ts">
import { unifiedFolderRole } from '~/utils/postboxAllInboxes';

/**
 * All sent, All drafts and the other unified folders, nested under All inboxes
 * in the app sidebar while one of them is open. The folder links keep the
 * mailbox or provider the list is narrowed to.
 */
const route = useRoute();
const { inboxes } = useInboxes();
const role = computed(() => unifiedFolderRole(route.params['folder']));
const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
const only = computed(() => {
	const raw = text(route.query['in']);
	return inboxes.value.some((inbox) => inbox.mailboxId === raw) ? raw : null;
});
</script>

<template>
	<LazyPostboxAllInboxesRail
		v-if="role"
		nested
		class="text-text-secondary"
		:role="role"
		:inboxes="inboxes"
		:only="only"
		:provider="text(route.query['provider'])"
		:category="text(route.query['category'])"
	/>
</template>
