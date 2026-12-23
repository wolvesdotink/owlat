<script setup lang="ts">
import type { Id } from '@owlat/api/dataModel';
import { resolvePostboxFolderParam } from '~/utils/postboxFolderParam';

/**
 * The open mailbox's folders, nested under its inbox in the app sidebar. The
 * rail loads on demand, so pages without mail do not download it.
 */
defineProps<{ mailboxId: Id<'mailboxes'> }>();

const route = useRoute();
// Search, Files and a label view show no folder, so none is marked there.
const folder = computed(() =>
	route.params['folder'] === undefined
		? { folderRole: '' }
		: resolvePostboxFolderParam(route.params['folder'])
);
</script>

<template>
	<!-- One root: the group folds this with v-show, and the rail has several. -->
	<div class="text-text-secondary [&_a]:py-1 [&_button]:py-1">
		<LazyPostboxFolderRail
			nested
			force-expanded
			:mailbox-id="mailboxId"
			:folder-role="folder.folderRole"
			:folder-id="'folderId' in folder ? folder.folderId : undefined"
		/>
	</div>
</template>
