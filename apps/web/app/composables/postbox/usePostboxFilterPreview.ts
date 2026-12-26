import { computed, ref, shallowRef, watch } from 'vue';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { FilterAction, FilterMatchType, MailFilterCondition } from './usePostboxFilters';

/** How long the rule has to rest before its preview is read again. */
const PREVIEW_DELAY_MS = 300;

/**
 * The filter editor's dry run: which recent mail the rule on screen matches.
 *
 * Opt-in rather than always-on, and only after a pause in typing: a preview
 * scans a fixed window of recent mail, so reading one on every keystroke would
 * be a scan per character for an answer nobody asked for yet.
 */
export function usePostboxFilterPreview(
	rule: () => {
		mailboxId: Id<'mailboxes'>;
		conditions: readonly MailFilterCondition[];
		matchType: FilterMatchType;
		actions: readonly FilterAction[];
	}
) {
	const previewOpen = ref(false);

	/** Only this kind of filter acts on mail in Spam. Apart, so other action edits read nothing. */
	const isSpamIncluded = computed(() => rule().actions.some(({ type }) => type === 'neverSpam'));

	/** What the rule on screen would preview. */
	const wanted = computed(() => {
		if (!previewOpen.value) return 'skip' as const;
		const { mailboxId, conditions, matchType } = rule();
		// A condition with no operand matches on an empty string, which would make
		// the preview claim the whole mailbox while the user is still typing.
		const usable = conditions.filter(
			(c) => c.field === 'hasAttachment' || (c.value ?? '').trim() !== '' || c.valueNumber != null
		);
		if (usable.length === 0) return 'skip' as const;
		return {
			mailboxId,
			// Copies: the applied args must not change while the person types on.
			conditions: usable.map((c) => ({ ...c })),
			...(matchType === 'any' ? { matchType: 'any' as const } : {}),
			...(isSpamIncluded.value ? { isSpamIncluded: true } : {}),
		};
	});

	/** The preview being read. Opening and closing apply at once, edits after a pause. */
	const applied = shallowRef(wanted.value);
	watch(wanted, (next, _previous, onCleanup) => {
		if (next === 'skip' || applied.value === 'skip') {
			applied.value = next;
			return;
		}
		const timer = setTimeout(() => (applied.value = next), PREVIEW_DELAY_MS);
		onCleanup(() => clearTimeout(timer));
	});

	const { data, isLoading, error, refetch } = useConvexQuery(
		api.mail.filters.preview,
		() => applied.value
	);

	return {
		previewOpen,
		preview: computed(() => data.value ?? null),
		// Skipped (no usable condition yet) is a different answer from a failed read.
		previewSkipped: computed(() => wanted.value === 'skip'),
		// The count of the previous text is never shown as the answer for the new one.
		previewLoading: computed(() => isLoading.value || applied.value !== wanted.value),
		previewError: error,
		refetchPreview: refetch,
	};
}
