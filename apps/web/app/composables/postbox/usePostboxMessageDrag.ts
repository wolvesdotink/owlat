/**
 * Drag a thread-list row (or the whole bulk selection) onto the folder rail:
 * drop on a folder to move it there, drop on a label to apply the label. The
 * Inbox's pinned band is a target too: a drop there pins the conversations.
 * An inbox in the sidebar takes the drag into that mailbox (Shift copies),
 * through the move picker's own transfer (`usePostboxMailboxTransfer`).
 *
 * The source list starts a SESSION carrying the dragged ids and its own move
 * verb, so a drop runs the exact path `v` and the bulk bar's Move run —
 * optimistic hide, failure restore, "Undo — Cmd+Z" — instead of a second
 * implementation living in the rail. The rail's rows only ask two questions of
 * the session: may this drag land here (utils/postboxMessageDrag.ts), and
 * what happens when it does.
 *
 * The grouped renderers (Conversations, Categories, Bundled, Sections) start a
 * pin-only session instead: they have neither a bulk selection nor a move verb
 * of their own, so their rows carry one message and only the band takes it.
 *
 * The session is module state rather than `useState`: it holds a callback,
 * there is only ever one pointer dragging, and it exists only between a
 * client-side dragstart and its dragend, so there is nothing to serialise.
 */

import type { Id } from '@owlat/api/dataModel';
import { inject, provide, type InjectionKey } from 'vue';
import {
	acceptsMessageDrop,
	dragMessageIds,
	POSTBOX_MESSAGE_DRAG_TYPE,
} from '~/utils/postboxMessageDrag';
import { usePostboxMailboxTransfer, type PostboxTransferMode } from './usePostboxMailboxTransfer';

export interface PostboxMessageDragSession {
	mailboxId: Id<'mailboxes'>;
	messageIds: Id<'mailMessages'>[];
	/** The list's folder (role or custom-folder id); null for label/search views. */
	sourceFolder: string | null;
	/**
	 * File the dragged rows into a folder, through the source list's own verb.
	 * Null for a pin-only source: the rail's folders and labels refuse it.
	 */
	moveTo: ((folderId: Id<'mailFolders'>) => Promise<unknown>) | null;
	/** Clear the bulk selection a landed move into another mailbox spent. */
	spent?: () => void;
}

const session = shallowRef<PostboxMessageDragSession | null>(null);
const draggedIds = computed(() => new Set<string>(session.value?.messageIds ?? []));

/**
 * The drag preview: a small pill ("Invoice 4471…" / "3 messages") instead of
 * the browser's snapshot of a full-width row, which covers the rail it is
 * being dragged onto. It only has to exist while `setDragImage` copies it.
 */
function setDragPreview(dataTransfer: DataTransfer, text: string) {
	const ghost = document.createElement('div');
	ghost.className = 'pbx-drag-ghost';
	ghost.textContent = text;
	document.body.appendChild(ghost);
	dataTransfer.setDragImage(ghost, 12, 12);
	setTimeout(() => ghost.remove(), 0);
}

export function usePostboxMessageDrag() {
	function start(event: DragEvent, next: PostboxMessageDragSession, previewText: string) {
		const dataTransfer = event.dataTransfer;
		if (!dataTransfer || next.messageIds.length === 0) return;
		session.value = next;
		// copyMove: a folder drop moves, a label drop copies (the row stays put).
		dataTransfer.effectAllowed = 'copyMove';
		dataTransfer.setData(POSTBOX_MESSAGE_DRAG_TYPE, JSON.stringify(next.messageIds));
		setDragPreview(dataTransfer, previewText);
	}

	function end() {
		session.value = null;
	}

	return {
		session: readonly(session),
		start,
		end,
		/** True for a row that is part of the drag in flight (the list dims it). */
		isDragged: (id: string) => draggedIds.value.has(id),
	};
}

/**
 * The source half for a thread list: what a grabbed row carries and what a
 * drop does with it. Grabbing a selected row carries the whole selection,
 * which a landed move then clears — the same outcome as the bulk bar's Move; any
 * other row travels alone. The move itself is the list's own `moveMany`, a
 * fifth entry point to the verb `v`, the bulk bar and the context menu share.
 */
export function usePostboxListRowDrag(opts: {
	/** Null for a list that spans mailboxes: its rows have no one rail to drop on. */
	mailboxId: Ref<Id<'mailboxes'> | null>;
	bulk: {
		ids: Ref<Id<'mailMessages'>[]>;
		isSelected: (id: Id<'mailMessages'>) => boolean;
		clear: () => void;
	};
	/** Resolves to whether the move landed. */
	moveMany: (ids: Id<'mailMessages'>[], folderId: Id<'mailFolders'>) => Promise<boolean>;
}) {
	const { t } = useI18n();
	const route = useRoute();
	const drag = usePostboxMessageDrag();

	/**
	 * The folder the list shows, as its route segment (a role, or a custom
	 * folder's id). Label views and search results have no `[folder]` segment:
	 * they are not one folder, so no destination is a no-op for them.
	 */
	function sourceFolder(): string | null {
		const param = route.params['folder'];
		return typeof param === 'string' && param !== '' ? param : null;
	}

	function start(row: { _id: Id<'mailMessages'>; subject: string }, event: DragEvent) {
		const mailboxId = opts.mailboxId.value;
		if (!mailboxId) return;
		const carriesSelection = opts.bulk.isSelected(row._id);
		const messageIds = dragMessageIds(row._id, opts.bulk.ids.value);
		drag.start(
			event,
			{
				mailboxId,
				messageIds,
				sourceFolder: sourceFolder(),
				moveTo: async (folderId) => {
					// Spent only once the move lands: a failed drop keeps the selection.
					if ((await opts.moveMany(messageIds, folderId)) && carriesSelection) {
						opts.bulk.clear();
					}
				},
				...(carriesSelection ? { spent: () => opts.bulk.clear() } : {}),
			},
			messageIds.length > 1
				? t('components.postbox.postboxThreadList.dragCount', { count: messageIds.length })
				: row.subject || t('components.postbox.postboxThreadRow.noSubject')
		);
	}

	return { start };
}

const LIST_MAILBOX_KEY: InjectionKey<Ref<Id<'mailboxes'>>> = Symbol('postbox-list-mailbox');

/**
 * Hands the list's mailbox to the grouped renderers below, so their rows can
 * start a drag stamped with it. Returns its argument.
 */
export function providePostboxListMailbox(mailboxId: Ref<Id<'mailboxes'>>) {
	provide(LIST_MAILBOX_KEY, mailboxId);
	return mailboxId;
}

/**
 * The source half for the grouped renderers: `source(messageId, subject)` is
 * the attribute/listener object a row binds with `v-bind`. A conversation row
 * passes its newest message (the server pins by message, resolving the
 * thread). Outside a Postbox list (no provided mailbox) rows stay undraggable.
 *
 * A row gets the same object on every render of its list: `v-bind` compares
 * each listener by identity, so fresh handlers would re-render every mounted
 * row whenever the list does.
 */
export function usePostboxPinRowDrag() {
	const { t } = useI18n();
	const mailboxId = inject(LIST_MAILBOX_KEY, null);
	const drag = usePostboxMessageDrag();

	function createSource(from: Ref<Id<'mailboxes'>>, messageId: string, subject: string) {
		return {
			draggable: 'true' as const,
			onDragstart: (event: DragEvent) =>
				drag.start(
					event,
					{
						mailboxId: from.value,
						messageIds: [messageId as Id<'mailMessages'>],
						sourceFolder: null,
						moveTo: null,
					},
					subject || t('components.postbox.postboxThreadRow.noSubject')
				),
			onDragend: () => drag.end(),
		};
	}

	const sources = new Map<string, { subject: string; attrs: ReturnType<typeof createSource> }>();
	function source(messageId: string | undefined, subject: string) {
		if (!mailboxId || !messageId) return {};
		const known = sources.get(messageId);
		if (known?.subject === subject) return known.attrs;
		const attrs = createSource(mailboxId, messageId, subject);
		sources.set(messageId, { subject, attrs });
		return attrs;
	}

	return { source };
}

/**
 * The listener object one drop target binds with `v-on`. `overKey` is the
 * highlight of the one row the pointer is over; `effect` picks the cursor for
 * the event (a Shift drop copies where that means something).
 */
function dropListeners(
	overKey: Ref<string | null>,
	end: () => void,
	key: string,
	accepts: (drag: PostboxMessageDragSession) => boolean,
	effect: (event: DragEvent) => 'move' | 'copy',
	onDrop: (drag: PostboxMessageDragSession, event: DragEvent) => unknown
) {
	const accepting = () => {
		const drag = session.value;
		return drag && accepts(drag) ? drag : null;
	};
	// Not calling preventDefault is how a row refuses a drop: the browser
	// then shows the no-drop cursor and never fires `drop` here.
	const over = (event: DragEvent) => {
		if (!accepting()) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = effect(event);
		overKey.value = key;
	};
	return {
		dragenter: over,
		dragover: over,
		dragleave: (event: DragEvent) => {
			// Moving between a row's own children fires leave on the row.
			const into = event.relatedTarget as Node | null;
			if (into && (event.currentTarget as Node).contains(into)) return;
			if (overKey.value === key) overKey.value = null;
		},
		drop: (event: DragEvent) => {
			const drag = accepting();
			if (!drag) return;
			event.preventDefault();
			// The source row may be hidden (and unmounted) by the move before its
			// dragend fires, so the drop closes the session itself.
			end();
			void onDrop(drag, event);
		},
	};
}

/**
 * Drop-target wiring for the rail. `folder(row)` and `label(id, apply)` each
 * return a listener object for `v-on`, and `isOverFolder` / `isOverLabel` drive
 * the highlight of the one row the pointer is over.
 */
export function usePostboxMessageDropTargets(mailboxId: Ref<Id<'mailboxes'> | null | undefined>) {
	const { end } = usePostboxMessageDrag();
	const overKey = ref<string | null>(null);

	// A drag that ends anywhere (dropped elsewhere, Esc) clears the highlight.
	watch(session, (value) => {
		if (!value) overKey.value = null;
	});

	const listeners = (
		key: string,
		accepts: (drag: PostboxMessageDragSession) => boolean,
		effect: 'move' | 'copy',
		onDrop: (drag: PostboxMessageDragSession) => unknown
	) => dropListeners(overKey, end, key, accepts, () => effect, onDrop);

	function folder(row: { _id: string; role?: string | null }) {
		return listeners(
			`folder:${row._id}`,
			(drag) =>
				!!drag.moveTo && !!mailboxId.value && acceptsMessageDrop(row, drag, mailboxId.value),
			'move',
			(drag) => drag.moveTo?.(row._id as Id<'mailFolders'>)
		);
	}

	function label(labelId: string, apply: (messageIds: Id<'mailMessages'>[]) => unknown) {
		return listeners(
			`label:${labelId}`,
			(drag) => !!drag.moveTo && drag.mailboxId === mailboxId.value,
			'copy',
			(drag) => apply(drag.messageIds)
		);
	}

	/**
	 * The pinned band. `accepts` lets a full band refuse the drop up front (the
	 * no-drop cursor) instead of taking it and toasting the refusal.
	 */
	function pin(accepts: () => boolean, apply: (messageIds: Id<'mailMessages'>[]) => unknown) {
		return listeners(
			'pin',
			(drag) => drag.mailboxId === mailboxId.value && accepts(),
			'copy',
			(drag) => apply(drag.messageIds)
		);
	}

	return {
		/** A message drag is in flight (the rail may spring folded groups open). */
		active: computed(() => session.value !== null),
		isOverFolder: (folderId: string) => overKey.value === `folder:${folderId}`,
		isOverLabel: (labelId: string) => overKey.value === `label:${labelId}`,
		isOverPin: () => overKey.value === 'pin',
		folder,
		label,
		pin,
	};
}

/**
 * Drop-target wiring for the sidebar's inboxes: a list drag dropped on another
 * mailbox moves the rows there, or copies them with Shift held, through the
 * same transfer the move picker's "Other mailboxes" runs (the team inbox
 * confirmation, the server's refusals, the undo). `mailbox(id)` is the
 * listener object for `v-on`, `isOver(id)` the highlight. A pin-only drag
 * (one conversation row of a grouped view) is refused, as the folder rail
 * refuses it.
 */
export function usePostboxMailboxDropTargets() {
	const { end } = usePostboxMessageDrag();
	const overKey = ref<string | null>(null);
	// The mailbox the drop came from, which the transfer reads its targets against.
	const source = ref('');
	const transfer = usePostboxMailboxTransfer(() => source.value);

	watch(session, (value) => {
		if (!value) overKey.value = null;
	});

	async function dropped(
		drag: PostboxMessageDragSession,
		targetId: Id<'mailboxes'>,
		mode: PostboxTransferMode
	) {
		source.value = drag.mailboxId;
		if (!(await transfer.confirmTarget(targetId))) return;
		const landed = await transfer.transfer(drag.messageIds, targetId, mode);
		if (landed && mode === 'move') drag.spent?.();
	}

	function mailbox(targetId: Id<'mailboxes'>) {
		return dropListeners(
			overKey,
			end,
			`mailbox:${targetId}`,
			(drag) => !!drag.moveTo && drag.mailboxId !== targetId,
			(event) => (event.shiftKey ? 'copy' : 'move'),
			(drag, event) => dropped(drag, targetId, event.shiftKey ? 'copy' : 'move')
		);
	}

	return {
		isOver: (mailboxId: string) => overKey.value === `mailbox:${mailboxId}`,
		mailbox,
	};
}
