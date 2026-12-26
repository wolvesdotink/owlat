/**
 * Saved replies in the Team inbox reply ({@link ThreadComposer}): the `;`
 * trigger typed into its textarea, the footer picker and palette rows
 * (`useComposerSavedReplyPicker`), and the prompt-on-insert dialog.
 *
 * The reply is plain text, so a reply's HTML is resolved as in the Postbox
 * (same variables, same gaps) and then turned into text at insertion. The
 * recipient's facts come from the thread's contact; `{{me.*}}` is the person
 * writing.
 *
 * A reply that leaves `[[...]]` gaps marks the composer gap-guarded: its gaps
 * hold Send like an AI draft's do (`useTeamComposerGaps`). The guard is saved
 * with the working draft (`isDraftGapGuarded`), and while the text is that
 * stored draft, untouched, the stored guard is the composer's.
 *
 * A reply's files are not attached here: a Team inbox reply owns every file
 * it carries, so taking one would mean a copy per insert. The person is told
 * to attach them by hand instead.
 */

import { shallowRef, type Ref } from 'vue';
import { hasDraftGaps } from '@owlat/shared/answerMode';
import { htmlToPlainText } from '@owlat/shared/html';
import type { SuggestionListHandle } from '@owlat/ui/utils/listboxField';
import { anchorToElementBox, type PopoverAnchorTarget } from '@owlat/ui/utils/popoverAnchor';
import type {
	EditorSnippet,
	SnippetPromptRequest,
} from '~/composables/postbox/usePostboxSnippetPicker';
import { useComposerSavedReplies } from '~/composables/useSavedReplies';
import { useComposerSavedReplyPicker } from '~/composables/useComposerSavedReplyPicker';
import { aiTextToHtml } from '~/utils/answerDraft';
import {
	detectSnippetTrigger,
	firstNameOf,
	rankSnippets,
	threadSubjectOf,
	type SnippetTrigger,
} from '~/utils/postboxSnippets';
import {
	promptedSnippetVariables,
	resolveSnippetBody,
	snippetVariableSourceKey,
	type SnippetVariableContext,
} from '~/utils/postboxSnippetVariables';
import { textareaCaretOffset } from '~/utils/textareaCaret';

/** Who a Team inbox reply goes to, as far as the thread knows. */
export interface SavedReplyRecipient {
	firstName?: string | null;
	lastName?: string | null;
	email?: string | null;
}

/**
 * Only `;` opens the dropdown here: `/` is the Postbox's older trigger, and in
 * plain text a path or "/s" at the end of a line would turn Enter into an insert.
 */
const TRIGGERS = [';'] as const;

/** Where a reply goes in the text: the selection, or the `;token` it replaces. */
type TextRange = { start: number; end: number };

export function useTeamComposerSavedReplies(opts: {
	rootEl: Ref<HTMLElement | null>;
	textarea: Ref<HTMLTextAreaElement | null>;
	body: Ref<string>;
	subject: () => string;
	recipient: () => SavedReplyRecipient | null;
	/** The person changed the text (stops a new agent draft from re-seeding it). */
	touched: Ref<boolean>;
	/** The stored working draft's guard, which holds while the text is untouched. */
	storedGuard: () => boolean;
}) {
	const { t, locale } = useI18n();
	const { user } = useAuth();
	const { replies, recordUse } = useComposerSavedReplies(() => null);
	const { showToast } = useToast();

	/** A saved reply put `[[...]]` gaps into the text: they hold Send. */
	const gapGuarded = ref(opts.storedGuard());
	// The text is the stored draft again (re-seeded, restored): so is the guard.
	watch([opts.touched, opts.storedGuard], ([touched, stored]) => {
		if (!touched) gapGuarded.value = stored;
	});

	const context = computed<SnippetVariableContext>(() => {
		const to = opts.recipient();
		const first = to?.firstName?.trim() || null;
		const last = to?.lastName?.trim() || null;
		const me = user.value?.name?.trim() || null;
		return {
			recipientFirstName: first,
			recipientLastName: last,
			recipientFullName: [first, last].filter(Boolean).join(' ') || null,
			recipientEmail: to?.email?.trim() || null,
			senderFirstName: firstNameOf(me) ?? null,
			senderName: me,
			senderEmail: user.value?.email ?? null,
			threadSubject: threadSubjectOf(opts.subject()) || null,
			date: new Date().toLocaleDateString(locale.value),
		};
	});

	// ── Writing a reply into the text ───────────────────────────────────────
	const prompt = ref<SnippetPromptRequest | null>(null);
	let promptRange: TextRange | null = null;

	function write(reply: EditorSnippet, answers: Record<string, string>, range: TextRange) {
		const resolved = resolveSnippetBody(reply.bodyHtml, {
			declared: reply.variables ?? [],
			context: context.value,
			gapLabel: (token, source) =>
				source && source !== 'prompt' ? t(snippetVariableSourceKey(source)) : token,
			answers,
		});
		const text = htmlToPlainText(resolved.html, { preserveBreaks: true }).trim();
		const value = opts.body.value;
		opts.body.value = `${value.slice(0, range.start)}${text}${value.slice(range.end)}`;
		opts.touched.value = true;
		recordUse(reply._id);
		// The text holds no link addresses, so a gap in one is not in this reply.
		if (hasDraftGaps(text)) gapGuarded.value = true;
		if (reply.attachmentCount) {
			showToast(t('shared.savedReplies.teamFilesNotAttached', { name: reply.name }), 'info');
		}
		const caret = range.start + text.length;
		void nextTick(() => {
			opts.textarea.value?.focus();
			opts.textarea.value?.setSelectionRange(caret, caret);
		});
	}

	function begin(reply: EditorSnippet, range: TextRange) {
		const fields = promptedSnippetVariables(reply.bodyHtml, reply.variables ?? []);
		if (fields.length === 0) return write(reply, {}, range);
		promptRange = range;
		prompt.value = { snippet: reply, fields };
	}

	function submitPrompt(answers: Record<string, string>) {
		const parked = prompt.value;
		const range = promptRange;
		prompt.value = null;
		promptRange = null;
		if (parked && range) write(parked.snippet, answers, range);
	}

	function cancelPrompt() {
		prompt.value = null;
		promptRange = null;
		opts.textarea.value?.focus();
	}

	/** The picker or the palette chose one: it replaces the selection. */
	function insertAtCaret(reply: EditorSnippet) {
		const el = opts.textarea.value;
		const end = opts.body.value.length;
		begin(reply, el ? { start: el.selectionStart, end: el.selectionEnd } : { start: end, end });
	}

	// ── The `;` trigger in the textarea ─────────────────────────────────────
	const trigger = ref<SnippetTrigger | null>(null);
	// Where the dropdown hangs: under the `;`, or the textarea when unmeasurable.
	const anchor = shallowRef<PopoverAnchorTarget | null>(null);
	// The rendered dropdown, which owns ↑ ↓ Enter Tab and the highlight.
	const list = shallowRef<SuggestionListHandle | null>(null);
	/**
	 * Template ref for the rendered list. One stable function: an inline arrow
	 * would be a new ref every render, which Vue answers by clearing and
	 * re-setting it, and that write would render again.
	 */
	function bindList(rendered: unknown) {
		list.value = rendered as SuggestionListHandle | null;
	}

	// The token last dismissed with Esc, so it stays closed until it changes.
	let dismissed: string | null = null;
	const items = computed(() =>
		trigger.value ? rankSnippets(replies.value, trigger.value.query) : []
	);

	function closeTrigger() {
		trigger.value = null;
		anchor.value = null;
	}

	/** Esc or a press elsewhere: closed until the `;token` changes. */
	function dismissTrigger() {
		if (trigger.value) dismissed = `${trigger.value.triggerStart}:${trigger.value.query}`;
		closeTrigger();
	}

	/** After an edit or a caret move: open, refresh or close the dropdown. */
	function refreshTrigger() {
		const el = opts.textarea.value;
		if (!el || el.selectionStart !== el.selectionEnd || replies.value.length === 0) {
			return closeTrigger();
		}
		const found = detectSnippetTrigger(el.value.slice(0, el.selectionStart), TRIGGERS);
		const token = found ? `${found.triggerStart}:${found.query}` : null;
		if (!found || token === dismissed) {
			if (!found) dismissed = null;
			return closeTrigger();
		}
		dismissed = null;
		trigger.value = found;
		// ";)" is a wink, not a shortcut: only open over something to pick.
		if (items.value.length === 0) return closeTrigger();
		const at = textareaCaretOffset(el, found.triggerStart);
		const box = el.getBoundingClientRect();
		anchor.value = at
			? anchorToElementBox(el, {
					left: box.left + at.left,
					top: box.top + at.top,
					width: 1,
					height: at.height,
				})
			: el;
	}

	function selectFromTrigger(reply: EditorSnippet) {
		const el = opts.textarea.value;
		closeTrigger();
		// Read the `;token` at the caret now: the caret may have moved since the
		// dropdown opened, and a stale start past the caret would duplicate text.
		const found =
			el && el.selectionStart === el.selectionEnd
				? detectSnippetTrigger(el.value.slice(0, el.selectionStart), TRIGGERS)
				: null;
		if (!found || !el) return insertAtCaret(reply);
		begin(reply, { start: found.triggerStart, end: el.selectionStart });
	}

	/** Keys that move the caret without an input event re-read the trigger. */
	const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
	function handleKeyup(event: KeyboardEvent) {
		if (CARET_KEYS.has(event.key)) refreshTrigger();
	}

	const footer = useComposerSavedReplyPicker({
		rootEl: opts.rootEl,
		replies,
		enabled: () => true,
		currentBodyHtml: () => aiTextToHtml(opts.body.value),
		insert: insertAtCaret,
	});

	/** The dropdown owns ↑ ↓ Enter Tab Esc while open; then ⌘;. True when consumed. */
	function handleKeydown(event: KeyboardEvent): boolean {
		if (trigger.value && anchor.value && items.value.length > 0) {
			// A pick comes back through `select`.
			if (list.value?.handleKeydown(event)) return true;
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				dismissTrigger();
				return true;
			}
		}
		return footer.handleKeydown(event);
	}

	return {
		footer,
		gapGuarded,
		prompt,
		submitPrompt,
		cancelPrompt,
		dropdown: {
			items,
			anchor,
			list,
			bindList,
			select: selectFromTrigger,
			close: closeTrigger,
			dismiss: dismissTrigger,
		},
		refreshTrigger,
		handleKeydown,
		handleKeyup,
	};
}
