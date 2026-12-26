/**
 * What Answer mode's page and its AI pieces may do to the composer they sit
 * around, in one object the composer exposes and hands to its
 * `#above-editor` slot:
 *
 *  - read what was written (plain text, for the ask coverage check);
 *  - make sure the draft row exists (an ask session hangs off it);
 *  - stream an AI draft into the editor and then settle it, replacing only the
 *    part the person writes (the quote and signature stay as they were) and
 *    recording the AI's text as the draft's baseline, like every AI draft, so
 *    the edit-learning loop can compare it with what is sent;
 *  - take the AI draft back out ("AI draft · Discard");
 *  - quote a passage selected in the conversation, beside what was written
 *    rather than in place of it;
 *  - take the attachments the server added, attach dropped files, set the
 *    follow-up reminder a promised date implies, and focus the body.
 *
 * Plus the footer's status line: gaps left, else the host's note ("2 of 3
 * asks covered"), else the save state.
 *
 * `[[...]]` gaps hold Send back only when the AI wrote them: an AI draft went
 * into this composer, or the host says the draft has an ask session or the
 * saved row is gap-guarded (a resumed draft, whose AI text arrived before this
 * composer mounted; the server refuses that send too). Anywhere else double brackets are the person's own text (a
 * wiki link, a template token), and the preflight chip names them as advice.
 */
import { computed, ref, type Ref } from 'vue';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { BackendOperationResult } from '~/composables/useBackendOperation';
import type { ComposerMode } from './usePostboxCompose';
import type { ComposerAttachment } from './usePostboxComposeAttachments';
import { freshDraftText, replaceAnswerText, splitAnswerBody } from '~/utils/answerDraft';
import { setAiWrittenText } from '~/utils/postboxAiWrittenText';
import { unmarkDesignText } from '~/utils/postboxDesignBody';
import { formatTime } from '~/utils/formatters';
import { insertSelectedQuote } from '~/utils/postboxSelectedQuote';

export interface AnswerComposerApi {
	/** What was written, as plain text (no quote, no signature). */
	draftText: Readonly<Ref<string>>;
	/** The AI draft currently in the editor, or null. */
	aiDraft: Readonly<Ref<string | null>>;
	/** The draft row, created (and saved) if it does not exist yet. */
	ensureDraftId: () => Promise<Id<'mailDrafts'> | null>;
	/** Show a draft still streaming in the editor. */
	streamAiDraft: (text: string) => void;
	/**
	 * Settle an AI draft in the editor and record it as the draft's baseline.
	 * `offerKey` names the thread's offered reply when the text is that reply
	 * (a prepared draft); every write applying it carries the key.
	 */
	applyAiDraft: (text: string, opts?: { offerKey?: string | null }) => Promise<void>;
	/** Put back what was written before the AI draft. */
	discardAiDraft: () => void;
	/**
	 * Add a selected passage's quote block (`buildSelectedQuote`) after the
	 * passages already quoted, before the signature and the quoted original.
	 * What was written, the envelope and the signature stay as they are, and an
	 * AI draft replacing the written part later leaves the quote in place.
	 * Absent where the reply is plain text (the Team inbox's), which offers no
	 * "Quote in reply".
	 */
	insertQuote?: (blockHtml: string) => void;
	/** The draft's attachments as the server now has them. */
	setAttachments: (list: readonly ComposerAttachment[]) => void;
	addFiles: (files: File[]) => Promise<void>;
	setFollowUp: (remindAt: number) => void;
	focusBody: () => void;
}

export function usePostboxComposerAnswerApi(opts: {
	bodyHtml: Ref<string>;
	composerMode: Readonly<Ref<ComposerMode>>;
	attachments: Ref<ComposerAttachment[]>;
	followUpRemindAt: Ref<number | null>;
	addFiles: (files: File[]) => Promise<void>;
	flush: () => Promise<BackendOperationResult<Id<'mailDrafts'> | null>>;
	focusBody: () => void;
	isSaving: Ref<boolean>;
	lastSavedAt: Ref<number | null>;
	gapCount: Readonly<Ref<number>>;
	/** The host knows of an ask session on this draft (see the header). */
	askSession?: () => boolean;
	/** The host's line for the save-state spot (Answer mode: asks covered). */
	statusNote: () => string | undefined;
}) {
	const { t, locale } = useI18n();
	const recordBaseline = useBackendOperation(api.mail.drafts.update, {
		label: () => t('shared.postbox.usePostboxCompose.saveOperation'),
		announce: false,
	});
	// The AI draft taken back out counts toward its sender's unused-draft streak.
	const recordDiscard = useBackendOperation(api.mail.draftPause.markAiDraftDiscarded, {
		label: () => t('shared.postbox.usePostboxCompose.saveOperation'),
		announce: false,
	});

	const aiDraft = ref<string | null>(null);
	/** What was written before the AI draft went in, for Discard. */
	let writtenBefore: string | null = null;

	function keepWrittenBefore() {
		if (writtenBefore === null) writtenBefore = splitAnswerBody(opts.bodyHtml.value).fresh;
	}

	const answerApi: AnswerComposerApi = {
		draftText: computed(() => freshDraftText(opts.bodyHtml.value)),
		aiDraft,
		async ensureDraftId() {
			// Only an acknowledged save counts: the row must hold what is on screen.
			const saved = await opts.flush();
			return saved.ok ? saved.result : null;
		},
		streamAiDraft(text) {
			// The builder starts over for text it did not write, so an open design
			// gets the draft once, when it is settled. Until then it can be edited.
			if (opts.composerMode.value === 'full') return;
			keepWrittenBefore();
			opts.bodyHtml.value = replaceAnswerText(opts.bodyHtml.value, text);
			setAiWrittenText(opts.bodyHtml, text);
		},
		async applyAiDraft(text, apply) {
			const offerKey = apply?.offerKey ?? undefined;
			keepWrittenBefore();
			opts.bodyHtml.value = replaceAnswerText(opts.bodyHtml.value, text);
			setAiWrittenText(opts.bodyHtml, text, offerKey);
			aiDraft.value = text;
			const saved = await opts.flush();
			if (saved.ok && saved.result) {
				await recordBaseline.run({
					draftId: saved.result,
					aiBaseline: text,
					...(offerKey ? { offerKey } : {}),
				});
			}
		},
		discardAiDraft() {
			// Null: nothing went in. A draft streamed beside an open design is held
			// back until it is settled, and can be taken back before that.
			if (writtenBefore !== null) {
				const { tail } = splitAnswerBody(opts.bodyHtml.value);
				// The design it was written in may have been left since.
				const isDesign = opts.composerMode.value === 'full';
				const written = isDesign ? writtenBefore : unmarkDesignText(writtenBefore);
				opts.bodyHtml.value = `${written}${tail}`;
			}
			writtenBefore = null;
			aiDraft.value = null;
			setAiWrittenText(opts.bodyHtml, null);
			opts.focusBody();
			// After the save that takes the AI text out, so the row holds what is on screen.
			void opts.flush().then((saved) => {
				if (saved.ok && saved.result) void recordDiscard.run({ draftId: saved.result });
			});
		},
		insertQuote(blockHtml) {
			opts.bodyHtml.value = insertSelectedQuote(opts.bodyHtml.value, blockHtml);
			opts.focusBody();
		},
		setAttachments(list) {
			opts.attachments.value = list.map((a) => ({
				storageId: a.storageId,
				filename: a.filename,
				contentType: a.contentType,
				size: a.size,
			}));
		},
		addFiles: (files) => opts.addFiles(files),
		setFollowUp(remindAt) {
			opts.followUpRemindAt.value = remindAt;
		},
		focusBody: () => opts.focusBody(),
	};

	const gapsHoldSend = computed(
		() => opts.gapCount.value > 0 && (aiDraft.value !== null || !!opts.askSession?.())
	);

	const footerStatus = computed(() => {
		if (gapsHoldSend.value) {
			return t(
				'components.postbox.postboxComposerFooter.gapsLeft',
				{ count: opts.gapCount.value },
				opts.gapCount.value
			);
		}
		if (opts.isSaving.value) return t('common.saving');
		const note = opts.statusNote();
		if (note) return note;
		if (!opts.lastSavedAt.value) return '';
		// Hours and minutes, in the locale's own 12/24-hour clock ("Saved 09:31").
		return t('components.postbox.postboxComposer.savedAt', {
			time: formatTime(opts.lastSavedAt.value, locale.value),
		});
	});

	return { answerApi, footerStatus, gapsHoldSend };
}
