/**
 * Switching the mailbox composer between plain writing and the design.
 *
 * Opening the design only turns the mode: the designer takes the written text
 * over once it is there (`utils/postboxDesignSync`), like it does for a draft
 * that is reopened with its design. Going back, the design's text becomes the
 * written text and the blocks are cleared. One of the two holds the message at a
 * time; a design kept behind the text would come back with what it said before.
 * Whoever would lose more than the text is asked first.
 */
import type { Ref } from 'vue';
import type { EditorBlock } from '@owlat/email-builder';
import { splitAnswerBody } from '@owlat/shared/answerMode';
import { isDesignText, unmarkDesignText } from '~/utils/postboxDesignBody';
import type { ComposerMode } from './usePostboxCompose';

export function usePostboxComposerMode(opts: {
	composerMode: Ref<ComposerMode>;
	bodyHtml: Ref<string>;
	bodyBlocks: Ref<EditorBlock[]>;
	/** The mode decides which body goes out; it waits for the saved one to load. */
	bodyPending: Readonly<Ref<boolean>>;
}) {
	const { t } = useI18n();
	const confirm = useConfirm();
	const { composerMode, bodyHtml, bodyBlocks, bodyPending } = opts;
	let isAsking = false;

	/** Whether plain writing can hold the whole design; unknown counts as no. */
	async function losesNothing(): Promise<boolean> {
		if (bodyBlocks.value.length === 0) return true;
		// With the designer on screen this is loaded already.
		const sync = await import('~/utils/postboxDesignSync').catch(() => null);
		return sync?.isPlainDesign(bodyBlocks.value) ?? false;
	}

	async function leaveDesign(): Promise<void> {
		// Blocks whose text the body does not hold (the designer never loaded) stay.
		const holdsDesign = () => isDesignText(splitAnswerBody(bodyHtml.value).fresh);
		if (holdsDesign()) {
			const mayLeave =
				(await losesNothing()) ||
				(await confirm({
					title: t('components.postbox.postboxComposer.leaveDesignConfirm.title'),
					body: t('components.postbox.postboxComposer.leaveDesignConfirm.body'),
					confirmText: t('components.postbox.postboxComposer.leaveDesignConfirm.confirm'),
					variant: 'warning',
				}));
			if (!mayLeave) return;
			const { fresh, tail } = splitAnswerBody(bodyHtml.value);
			bodyHtml.value = `${unmarkDesignText(fresh)}${tail}`;
			bodyBlocks.value = [];
		}
		composerMode.value = 'simple';
	}

	async function switchMode(target: ComposerMode): Promise<void> {
		if (bodyPending.value || isAsking || target === composerMode.value) return;
		if (target === 'full') {
			composerMode.value = 'full';
			return;
		}
		isAsking = true;
		try {
			await leaveDesign();
		} finally {
			isAsking = false;
		}
	}

	return { switchMode };
}
