<script setup lang="ts">
/**
 * The label tree, in two modes over one implementation.
 *
 * `nav` (the folder rail) is pure navigation: colour, name, unread count and
 * the twisty. A collapsed branch shows its rolled-up count, so folding `Work`
 * away never hides the fact that something under it is unread. Right-clicking a
 * row offers "Mark all as read" for that label and reaches the manage surface —
 * an entry point, not a second rendering.
 *
 * `manage` (inside "Manage folders & labels") is where the row's verbs live:
 * rename in place, recolour, delete, and reorder — drag-first with the
 * keyboard-reachable ▲/▼ equivalent that writes exactly the same sibling order
 * the drop does, so the feature is not mouse-only. It is the same tree rather
 * than a flat list because reparenting only makes sense with the hierarchy on
 * screen.
 */

import type { Id } from '@owlat/api/dataModel';
import type { ContextMenuItem } from '@owlat/ui/components/ui/ContextMenu.vue';
import { flattenLabelTree, labelAncestorIds } from '~/utils/postboxLabelTree';
import { moveSibling } from '~/utils/postboxReorder';
import { LABEL_PRESET_COLORS } from '~/utils/labelPalette';
import { usePostboxMessageDropTargets } from '~/composables/postbox/usePostboxMessageDrag';
import {
	CheckAllIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	ChevronUpIcon,
	PencilIcon,
	PinIcon,
	PlusIcon,
	Slider1Icon,
	TrashIcon,
} from '@coolicons/vue';

const props = withDefaults(
	defineProps<{
		mailboxId: Id<'mailboxes'>;
		/** The label whose view is open, so its branch can be revealed. */
		activeLabelId?: string;
		/** Render the CRUD affordances instead of navigation links. */
		manage?: boolean;
		/** Render nothing, not a "no labels" line, when there are none. */
		hideEmpty?: boolean;
	}>(),
	{ activeLabelId: undefined, manage: false, hideEmpty: false }
);

const { t } = useI18n();

const mailboxIdRef = computed(() => props.mailboxId);
const { labels, labelTree, reorder, setParent, rename, setColor, remove, applyToMessages } =
	usePostboxLabels(mailboxIdRef);
const { collapsedIds, toggle, expandAll } = usePostboxLabelCollapse();
const { openManager, editLabelId } = usePostboxManageDialog();
const folderBulk = usePostboxFolderBulk(mailboxIdRef);

const PRESET_COLORS = LABEL_PRESET_COLORS;
// Swatches are named by their token ("Terracotta"), never by the stored hex.
const colorName = (token: string) =>
	t(
		`components.postbox.postboxLabelManager.colors.${token.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())}`
	);

// Navigating to a label inside a folded branch must not leave the rail showing
// no selection at all.
watch(
	() => props.activeLabelId,
	(id) => {
		if (id) expandAll(labelAncestorIds(labels.value, id));
	},
	{ immediate: true }
);

const rows = computed(() => flattenLabelTree(labelTree.value, collapsedIds.value));

/** The sibling run a label belongs to, in rendered order — what reorder writes. */
function siblingIds(labelId: string): Id<'mailLabels'>[] {
	const parentId = labels.value.find((l) => l._id === labelId)?.parentId;
	const findRun = (nodes: typeof labelTree.value): Id<'mailLabels'>[] | null => {
		for (const node of nodes) {
			if (node.label.parentId === parentId && node.label._id === labelId) {
				return nodes.map((n) => n.label._id as Id<'mailLabels'>);
			}
			const hit = findRun(node.children);
			if (hit) return hit;
		}
		return null;
	};
	return findRun(labelTree.value) ?? [];
}

async function move(labelId: string, delta: -1 | 1) {
	const ids = siblingIds(labelId);
	const next = moveSibling(ids, labelId, delta);
	// `moveSibling` returns the input unchanged at either end, so an edge press
	// costs no round trip.
	if (next.every((id, i) => id === ids[i])) return;
	await reorder(next as Id<'mailLabels'>[]);
}

const draggingId = ref<string | null>(null);
const dropTargetId = ref<string | null>(null);

function onDragStart(labelId: string) {
	draggingId.value = labelId;
}

function onDragOver(labelId: string) {
	if (draggingId.value && draggingId.value !== labelId) dropTargetId.value = labelId;
}

async function onDrop(targetId: string) {
	const sourceId = draggingId.value;
	draggingId.value = null;
	dropTargetId.value = null;
	if (!sourceId || sourceId === targetId) return;

	const source = labels.value.find((l) => l._id === sourceId);
	const target = labels.value.find((l) => l._id === targetId);
	if (!source || !target) return;

	// Dropping across branches is a REPARENT to the target's parent followed by
	// a position write, so one gesture cannot leave the label somewhere the user
	// did not aim for. Same-parent drops skip straight to the position write.
	if (source.parentId !== target.parentId) {
		await setParent(
			sourceId as Id<'mailLabels'>,
			(target.parentId ?? null) as Id<'mailLabels'> | null
		);
	}
	const run = siblingIds(targetId).filter((id) => id !== sourceId);
	const at = run.indexOf(targetId as Id<'mailLabels'>);
	run.splice(at === -1 ? run.length : at, 0, sourceId as Id<'mailLabels'>);
	await reorder(run);
}

// The label drag above only exists in manage mode; in nav mode the rows must
// not claim a drop they will not handle.
function onRowDragOver(event: DragEvent, labelId: string) {
	if (!props.manage) return;
	event.preventDefault();
	onDragOver(labelId);
}

function onRowDrop(event: DragEvent, labelId: string) {
	if (!props.manage) return;
	event.preventDefault();
	void onDrop(labelId);
}

// ── nav mode: drop dragged messages on a label to apply it ──
// The rows stay where they are (a label is not a location), so the toast is
// the only sign the drop did anything.
const messageDrop = usePostboxMessageDropTargets(mailboxIdRef);
const { showToast } = useToast();

async function labelDropped(label: { _id: string; name: string }, ids: Id<'mailMessages'>[]) {
	const outcome = await applyToMessages(ids, label._id as Id<'mailLabels'>);
	if (!outcome.ok) return;
	// `changed` counts only messages that did not carry the label yet.
	const count = outcome.result.changed;
	showToast(
		count > 0
			? t('components.postbox.postboxLabelTree.labelApplied', { name: label.name, count }, count)
			: t('components.postbox.postboxLabelTree.labelAlreadyApplied', { name: label.name }),
		count > 0 ? 'success' : 'info'
	);
}

// ── manage mode: rename in place ──────────────────────────────────────────
// The name button unmounts when its field mounts, so focus is moved by hand:
// into the field on start, back to the row's name on commit or cancel.
const rootEl = ref<HTMLElement | null>(null);
const renameInput = ref<HTMLInputElement | null>(null);
// A function ref: a string ref inside the row v-for would collect an array.
function bindRenameInput(el: unknown) {
	renameInput.value = el instanceof HTMLInputElement ? el : null;
}
const renamingId = ref<string | null>(null);
const renameName = ref('');

async function startRename(labelId: string, currentName: string) {
	renamingId.value = labelId;
	renameName.value = currentName;
	await nextTick();
	renameInput.value?.focus();
	renameInput.value?.select();
}

async function focusRenameButton(labelId: string) {
	await nextTick();
	rootEl.value?.querySelector<HTMLElement>(`[data-label-rename="${CSS.escape(labelId)}"]`)?.focus();
}

async function commitRename() {
	const id = renamingId.value;
	if (!id) return;
	const hadFocus = renameInput.value === document.activeElement;
	renamingId.value = null;
	if (hadFocus) void focusRenameButton(id);
	await rename(id as Id<'mailLabels'>, renameName.value);
}

function cancelRename() {
	const id = renamingId.value;
	renamingId.value = null;
	if (id) void focusRenameButton(id);
}

// Deleting strips the label from every message that carries it, and recreating
// it does not put it back, so it asks first (as folder delete does).
const confirm = useConfirm();
async function confirmRemove(label: { _id: string; name: string }) {
	const yes = await confirm({
		title: t('components.postbox.postboxLabelTree.deleteConfirm.title', { name: label.name }),
		body: t('components.postbox.postboxLabelTree.deleteConfirm.body'),
		confirmText: t('components.postbox.postboxLabelTree.deleteConfirm.confirm'),
		variant: 'danger',
	});
	if (yes) await remove(label._id as Id<'mailLabels'>);
}

// A rail context menu can ask for one row in edit mode; the request is consumed
// so re-opening the dialog later does not silently re-arm the same rename.
watch(
	editLabelId,
	(id) => {
		if (!props.manage || !id) return;
		const label = labels.value.find((l) => l._id === id);
		if (label) startRename(label._id, label.name);
		editLabelId.value = null;
	},
	{ immediate: true }
);

/**
 * Right-click on a nav row: "Mark all as read" for the label's own messages (a
 * child label's are its own row's), then entry points into the manage surface.
 */
function menuItems(label: { _id: string; name: string }, unreadCount: number): ContextMenuItem[] {
	return [
		{
			id: 'mark-all-read',
			label: t('components.postbox.postboxFolderActions.markAllRead'),
			icon: CheckAllIcon,
			disabled: unreadCount === 0,
			run: () =>
				void folderBulk.markRead({
					kind: 'label',
					mailboxId: props.mailboxId,
					labelId: label._id as Id<'mailLabels'>,
				}),
		},
		{
			id: 'rename',
			label: t('components.postbox.postboxLabelTree.renameLabel'),
			icon: PencilIcon,
			separatorBefore: true,
			run: () => openManager({ editLabelId: label._id as Id<'mailLabels'> }),
		},
		{
			id: 'new',
			label: t('components.postbox.postboxFolderRail.newLabel'),
			icon: PlusIcon,
			run: () => openManager({ section: 'labels', create: true }),
		},
		{
			id: 'manage',
			label: t('components.postbox.postboxLabelManager.title'),
			icon: Slider1Icon,
			separatorBefore: true,
			run: () => openManager({ section: 'labels' }),
		},
	];
}
</script>

<template>
	<ul ref="rootEl" class="flex flex-col gap-0.5">
		<UiContextMenu
			v-for="row in rows"
			:key="row.label._id"
			:items="manage ? [] : menuItems(row.label, row.unreadCount)"
		>
			<template #default="{ onContextmenu, onKeydown }">
				<li
					class="group flex items-center"
					:class="{ 'opacity-50': draggingId === row.label._id }"
					:draggable="manage"
					@contextmenu="onContextmenu"
					@keydown="onKeydown"
					@dragstart="manage && onDragStart(row.label._id)"
					@dragover="onRowDragOver($event, row.label._id)"
					@dragleave="dropTargetId = null"
					@drop="onRowDrop($event, row.label._id)"
					@dragend="
						draggingId = null;
						dropTargetId = null;
					"
				>
					<!-- Indent by depth; the twisty occupies the same slot on a leaf so
					     names stay aligned down a branch. -->
					<span :style="{ width: `${row.depth * 0.75}rem` }" class="flex-shrink-0" />
					<button
						v-if="row.children.length > 0"
						type="button"
						class="w-4 h-4 flex items-center justify-center text-text-tertiary hover:text-text-primary flex-shrink-0"
						:aria-expanded="!collapsedIds.has(row.label._id)"
						:aria-label="
							collapsedIds.has(row.label._id)
								? t('components.postbox.postboxLabelTree.expand', { name: row.label.name })
								: t('components.postbox.postboxLabelTree.collapse', { name: row.label.name })
						"
						@click="toggle(row.label._id)"
					>
						<component
							:is="collapsedIds.has(row.label._id) ? ChevronRightIcon : ChevronDownIcon"
							class="w-3 h-3"
						/>
					</button>
					<span v-else class="w-4 flex-shrink-0" />

					<!-- Nav: one link, nothing else. -->
					<NuxtLink
						v-if="!manage"
						:to="`/dashboard/postbox/label/${row.label._id}`"
						:aria-current="activeLabelId === row.label._id ? 'page' : undefined"
						class="flex-1 flex items-center gap-2 px-1.5 py-1 rounded text-sm hover:bg-bg-surface min-w-0"
						:class="{
							'bg-bg-surface text-brand': activeLabelId === row.label._id,
							'pbx-drop-target': messageDrop.isOverLabel(row.label._id),
						}"
						v-on="messageDrop.label(row.label._id, (ids) => labelDropped(row.label, ids))"
					>
						<span
							class="w-2.5 h-2.5 rounded-full flex-shrink-0"
							:style="{ backgroundColor: row.label.color || 'var(--color-text-tertiary)' }"
						/>
						<PinIcon v-if="row.label.isPinned" class="w-3 h-3 flex-shrink-0 text-text-tertiary" />
						<span class="truncate flex-1">{{ row.label.name }}</span>
						<!-- Collapsed rows carry the branch total, so folding a branch never
						     hides unread mail; expanded rows show only their own. -->
						<span
							v-if="(collapsedIds.has(row.label._id) ? row.totalUnreadCount : row.unreadCount) > 0"
							class="text-xs font-medium text-text-secondary flex-shrink-0"
						>
							{{ collapsedIds.has(row.label._id) ? row.totalUnreadCount : row.unreadCount }}
						</span>
					</NuxtLink>

					<!-- Manage: the row's verbs, with room for their labels. -->
					<template v-else>
						<div
							class="flex-1 flex items-center gap-2 px-1.5 py-1 rounded min-w-0"
							:class="{ 'ring-1 ring-brand': dropTargetId === row.label._id }"
						>
							<input
								v-if="renamingId === row.label._id"
								:ref="bindRenameInput"
								v-model="renameName"
								type="text"
								class="input input-sm flex-1"
								:aria-label="t('components.postbox.postboxLabelTree.nameAriaLabel')"
								@blur="commitRename"
								@keyup.enter="commitRename"
								@keyup.escape="cancelRename"
							/>
							<template v-else>
								<button
									type="button"
									:data-label-rename="row.label._id"
									class="flex-1 truncate text-left text-sm hover:text-text-primary"
									:aria-label="
										t('components.postbox.postboxLabelTree.renameAriaLabel', {
											name: row.label.name,
										})
									"
									@click="startRename(row.label._id, row.label.name)"
								>
									{{ row.label.name }}
								</button>
								<span class="flex items-center gap-1 flex-shrink-0">
									<UiTooltip
										v-for="color in PRESET_COLORS"
										:key="color.hex"
										:text="
											t('components.postbox.postboxLabelManager.setColor', {
												color: colorName(color.token),
											})
										"
									>
										<button
											type="button"
											class="w-3.5 h-3.5 rounded-full border pointer-coarse:w-6 pointer-coarse:h-6"
											:class="
												row.label.color === color.hex ? 'border-text-primary' : 'border-transparent'
											"
											:style="{ backgroundColor: color.hex }"
											:aria-pressed="row.label.color === color.hex"
											:aria-label="
												t('components.postbox.postboxLabelManager.setColor', {
													color: colorName(color.token),
												})
											"
											@click="setColor(row.label._id as Id<'mailLabels'>, color.hex)"
										/>
									</UiTooltip>
								</span>
							</template>
						</div>
						<!-- Keyboard-reachable equivalent of the drag: same write, one step. -->
						<button
							type="button"
							class="p-0.5 text-text-tertiary hover:text-text-primary pointer-coarse:p-2"
							:aria-label="
								t('components.postbox.postboxLabelTree.moveUp', { name: row.label.name })
							"
							@click="move(row.label._id, -1)"
						>
							<ChevronUpIcon class="w-3 h-3" />
						</button>
						<button
							type="button"
							class="p-0.5 text-text-tertiary hover:text-text-primary pointer-coarse:p-2"
							:aria-label="
								t('components.postbox.postboxLabelTree.moveDown', { name: row.label.name })
							"
							@click="move(row.label._id, 1)"
						>
							<ChevronDownIcon class="w-3 h-3" />
						</button>
						<UiTooltip :text="t('components.postbox.postboxLabelManager.deleteLabel')">
							<button
								type="button"
								class="p-1 rounded text-text-tertiary hover:text-error hover:bg-error/10 pointer-coarse:p-2.5"
								:aria-label="
									t('components.postbox.postboxLabelTree.deleteAriaLabel', { name: row.label.name })
								"
								@click="confirmRemove(row.label)"
							>
								<TrashIcon class="w-4 h-4" />
							</button>
						</UiTooltip>
					</template>
				</li>
			</template>
		</UiContextMenu>
		<li v-if="rows.length === 0 && !hideEmpty" class="text-xs text-text-tertiary px-2 py-1">
			{{ t('components.postbox.postboxFolderRail.noLabels') }}
		</li>
	</ul>
</template>
