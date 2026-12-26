import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { api } from '@owlat/api';
import type { Doc, Id } from '@owlat/api/dataModel';
import type { BackendOperationResult } from '~/composables/useBackendOperation';

/** A message as the spam verbs see it. */
export interface PostboxSpamMessage {
	_id: string;
	/** Read from the live row where the thread has one. */
	folderId?: string;
}

type MovedRows = {
	moved: Array<{ messageId: Id<'mailMessages'>; sourceFolderId: Id<'mailFolders'> }>;
} | null;

type MoveOutcome = BackendOperationResult<MovedRows>;

/**
 * The reader's verbs about spam: report, "Not spam", never send this sender to
 * Spam again, and block. Taking a message in or out of Spam advances the reader
 * only when it is the open one; on an older message of the conversation the
 * reader stays.
 *
 * Whether a message is in Spam is read off its folder. The verdict does not say
 * it: a failed DMARC check or a late category files mail to Spam without one.
 */
export function usePostboxReaderSpam(opts: {
	openMessage: () => PostboxSpamMessage;
	messages: ComputedRef<ReadonlyArray<PostboxSpamMessage>>;
	folders: Ref<ReadonlyArray<Pick<Doc<'mailFolders'>, '_id' | 'role'>>>;
	runAndAdvance: (run: () => Promise<BackendOperationResult<unknown>>) => Promise<void>;
	registerUndo: (
		kind: 'spam' | 'moved',
		outcome: MoveOutcome,
		extra?: { before?: () => Promise<unknown> }
	) => void;
}) {
	const { t } = useI18n();
	const { showToast } = useToast();

	const reportSpamOp = useBackendOperation(api.mail.messageActions.reportSpam, {
		label: () => t('components.postbox.postboxThreadReader.reportSpam'),
	});
	const notSpamOp = useBackendOperation(api.mail.messageActions.notSpam, {
		label: () => t('components.postbox.postboxThreadReader.notSpamOperation'),
	});
	const blockSenderOp = useBackendOperation(api.mail.messageActions.blockSender, {
		label: () => t('components.postbox.postboxThreadReader.blockSender'),
	});

	const spamFolderId = computed(() => opts.folders.value.find((f) => f.role === 'spam')?._id);

	function isInSpam(message: PostboxSpamMessage): boolean {
		const live = opts.messages.value.find((m) => m._id === message._id);
		const folderId = live?.folderId ?? message.folderId;
		return folderId !== undefined && folderId === spamFolderId.value;
	}

	function move(messageId: string, run: () => Promise<MoveOutcome>) {
		if (messageId === opts.openMessage()._id) void opts.runAndAdvance(run);
		else void run();
	}

	function reportSpamMessage(messageId: string) {
		const messageIds = [messageId as Id<'mailMessages'>];
		move(messageId, async () => {
			const result = await reportSpamOp.run({ messageIds });
			// Undo = notSpam (clears the verdict, parks in Inbox) + move back to
			// the true source folder when it wasn't the Inbox.
			opts.registerUndo('spam', result, { before: () => notSpamOp.run({ messageIds }) });
			return result;
		});
	}

	function notSpamMessage(messageId: string) {
		const messageIds = [messageId as Id<'mailMessages'>];
		move(messageId, async () => {
			const result = await notSpamOp.run({ messageIds });
			opts.registerUndo('moved', result, { before: () => reportSpamOp.run({ messageIds }) });
			return result;
		});
	}

	/** The message whose sender the "never send to Spam" dialog is about. */
	const neverSpamMessageId = ref<string | null>(null);
	function neverSpamSenderOf(messageId: string) {
		neverSpamMessageId.value = messageId;
	}

	async function blockSenderOf(messageId: string) {
		const outcome = await blockSenderOp.run({ messageId: messageId as Id<'mailMessages'> });
		if (outcome.ok && outcome.result?.isTrustRemoved) {
			showToast(t('components.postbox.neverSpam.trustRemoved'), 'info');
		}
	}

	return {
		isInSpam,
		reportSpamMessage,
		notSpamMessage,
		neverSpamMessageId,
		neverSpamSenderOf,
		blockSenderOf,
	};
}

/** What a message card's ⋯ menu needs of it, through the reader context. */
export type PostboxReaderSpamVerbs = Pick<
	ReturnType<typeof usePostboxReaderSpam>,
	'isInSpam' | 'notSpamMessage' | 'neverSpamSenderOf'
>;
