/**
 * Attachment machinery for the compose draft: upload/remove, and the files the
 * draft owes (an iCalendar RSVP reply, a forward's attachments), which the
 * server copies on and which show as chips beside the uploads
 * (usePostboxComposeExpected). Split out of usePostboxCompose so each file
 * stays a readable size; it operates on the same draft via the parent's
 * ensureDraft/draftId.
 */

import type { Ref } from 'vue';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { ATTACHMENT_COMPOSE_LIMITS, MAX_ATTACHMENT_BYTES } from '@owlat/shared/attachments';
import { unsafeEmailImageFormat } from '@owlat/shared/emailImageFormats';
import { downscaleImageFile } from './postboxInlineImage';
import { attachmentMeter } from './postboxAttachmentMeter';
import { createAttachmentUploads, xhrPutFile } from './postboxAttachmentUploads';
import { holdPendingWork } from '~/lib/pendingOperations';
import { uploadedStorageId } from '~/utils/storageUpload';
import type { InitialHydrationState } from './usePostboxComposeHydration';
import {
	usePostboxComposeExpected,
	type ExpectedAttachmentRequest,
} from './usePostboxComposeExpected';
import { INLINE_CONTENT_ID_SUFFIX } from '~/utils/postboxInlineImageSrc';
import { appendShareLinkBlock, shareLinkBlockHtml } from '~/utils/postboxShareLink';

// Per-file attachment ceiling for user-facing copy, derived from the shared cap
// (mirrors MAX_LIBRARY_FILE_MB) so the label moves with MAX_ATTACHMENT_BYTES.
const MAX_ATTACHMENT_MB = MAX_ATTACHMENT_BYTES / 1024 / 1024;

// Per-message combined-size ceiling for user-facing copy, derived from the shared
// compose limit so the label moves with ATTACHMENT_COMPOSE_LIMITS.maxTotalBytes.
const MAX_TOTAL_MB = ATTACHMENT_COMPOSE_LIMITS.maxTotalBytes / 1024 / 1024;

export interface ComposerAttachment {
	storageId: string;
	filename: string;
	contentType: string;
	size: number;
	/** A saved reply's file the draft only references: it cannot become a share link. */
	savedReplyId?: string;
}

export function usePostboxComposeAttachments(opts: {
	ensureDraft: () => Promise<Id<'mailDrafts'> | null>;
	draftId: Ref<Id<'mailDrafts'> | null>;
	/**
	 * The draft body. "Share as link instead" edits it: the attachment leaves the
	 * message and a link block takes its place, so the two halves of the swap
	 * have to happen against the same ref the parent autosaves.
	 */
	bodyHtml?: Ref<string>;
	/**
	 * True while a reopened draft's body has not loaded. The share swap appends
	 * its link block to the body, which is still empty then, so the swap would
	 * leave a link-only body that replaces the saved one.
	 */
	bodyLocked?: () => boolean;
	/** What the open asked the new row to owe (a generated file, a forward's files). */
	expectedAttachments?: ExpectedAttachmentRequest[];
	/** Whether a reopened row has been merged (its attachments are shown then). */
	rowState?: () => InitialHydrationState;
}) {
	const { t, locale } = useI18n();
	const generateUploadUrl = useBackendOperation(api.storage.files.generateUploadUrl, {
		label: () => t('shared.postbox.usePostboxComposeAttachments.prepareUploadOperation'),
	});
	const addAttachmentOp = useBackendOperation(api.mail.drafts.addAttachment, {
		label: () => t('shared.postbox.usePostboxComposeAttachments.attachOperation'),
	});
	const removeAttachmentOp = useBackendOperation(api.mail.drafts.removeAttachment, {
		label: () => t('shared.postbox.usePostboxComposeAttachments.removeOperation'),
	});

	/** Megabyte ceilings read out in the active locale's number format. */
	const formatMb = (mb: number) => new Intl.NumberFormat(locale.value).format(mb);

	const attachments = ref<ComposerAttachment[]>([]);
	// Inline-image uploads still use their own path; count them so `isUploading`
	// covers both surfaces. File attachments track their own per-chip state below.
	const uploadingCount = ref(0);

	const { showToast } = useToast();

	// Object URLs for committed image attachments, keyed by storageId, so the
	// chip can show a thumbnail without a second fetch. Revoked on removal/unmount.
	const thumbUrls = new Map<string, string>();

	// Per-file upload chips (progress / cancel / retry / thumbnail). Committed
	// uploads graduate into `attachments` via onCommitted; the transport (Convex
	// upload URL + XHR + addAttachment) is injected so the state machine stays
	// testable and this composable owns only the wiring.
	const uploader = createAttachmentUploads({
		generateUploadUrl: async () => {
			const minted = await generateUploadUrl.run({});
			return minted.ok ? minted.result : null;
		},
		putFile: xhrPutFile,
		attach: async (a) => {
			const draftIdVal = opts.draftId.value;
			if (!draftIdVal) return false;
			// addAttachment returns its own `{ ok }`; a failed operation is the
			// envelope's `ok: false` and never reaches it.
			const result = await addAttachmentOp.run({
				draftId: draftIdVal,
				storageId: a.storageId as Id<'_storage'>,
				filename: a.filename,
				contentType: a.contentType,
				size: a.size,
			});
			return result.ok && result.result.ok;
		},
		// A cancelled upload whose attach still committed comes off the draft.
		detach: async (a) => {
			const draftIdVal = opts.draftId.value;
			if (!draftIdVal) return false;
			const result = await removeAttachmentOp.run({
				draftId: draftIdVal,
				storageId: a.storageId as Id<'_storage'>,
			});
			return result.ok && !!result.result?.ok;
		},
		onCommitted: (a, thumbUrl) => {
			if (thumbUrl) thumbUrls.set(a.storageId, thumbUrl);
			// The row may have shown it already (usePostboxComposeExpected).
			if (!attachments.value.some((shown) => shown.storageId === a.storageId)) {
				attachments.value = [...attachments.value, a];
			}
		},
	});

	// The files the draft owes show as chips beside the uploads, and hold Send.
	const expected = usePostboxComposeExpected({
		draftId: opts.draftId,
		requests: opts.expectedAttachments ?? [],
		ensureDraft: opts.ensureDraft,
		rowState: opts.rowState ?? (() => 'ready'),
		attachments,
	});
	const uploads = computed(() => [...uploader.uploads.value, ...expected.chips.value]);

	const isUploading = computed(
		() => uploader.isUploading.value || uploadingCount.value > 0 || expected.pending.value
	);

	// Total-size meter across committed + in-flight attachments.
	const attachmentSizeMeter = computed(() => {
		const committed = attachments.value.reduce((sum, a) => sum + a.size, 0);
		const inflight = uploads.value.reduce((sum, c) => sum + c.size, 0);
		return attachmentMeter(committed + inflight);
	});

	/** Object URL for a committed image attachment's thumbnail, or null. */
	function thumbUrlFor(storageId: string): string | null {
		return thumbUrls.get(storageId) ?? null;
	}

	/**
	 * Reject files that would breach a per-message limit up front, then upload the
	 * rest as tracked chips. Three gates, mirroring the server-side enforcement so
	 * the interactive path can never queue more than the send path accepts:
	 *   - per-file byte cap (MAX_ATTACHMENT_BYTES),
	 *   - attachment COUNT cap (ATTACHMENT_COMPOSE_LIMITS.maxCount),
	 *   - combined-SIZE cap (ATTACHMENT_COMPOSE_LIMITS.maxTotalBytes),
	 * counting committed + in-flight attachments so a user can't queue ten oversized
	 * files and OOM the send.
	 *
	 * Takes an array, never a live `FileList`: the files are read after the
	 * draft row is awaited, and a file input's list is empty by then.
	 */
	async function addFiles(files: File[]) {
		const id = await opts.ensureDraft();
		if (!id) return;
		// Existing footprint: committed attachments + still-uploading chips.
		let currentCount = attachments.value.length + uploads.value.length;
		let currentBytes =
			attachments.value.reduce((sum, a) => sum + a.size, 0) +
			uploads.value.reduce((sum, c) => sum + c.size, 0);
		const accepted: File[] = [];
		for (const file of files) {
			if (file.size > MAX_ATTACHMENT_BYTES) {
				showToast(
					t('shared.postbox.usePostboxComposeAttachments.tooLarge', {
						filename: file.name,
						max: formatMb(MAX_ATTACHMENT_MB),
					}),
					'error'
				);
				continue;
			}
			if (currentCount >= ATTACHMENT_COMPOSE_LIMITS.maxCount) {
				showToast(
					t('shared.postbox.usePostboxComposeAttachments.tooManyFiles', {
						count: ATTACHMENT_COMPOSE_LIMITS.maxCount,
					}),
					'error'
				);
				break;
			}
			if (currentBytes + file.size > ATTACHMENT_COMPOSE_LIMITS.maxTotalBytes) {
				showToast(
					t('shared.postbox.usePostboxComposeAttachments.totalTooLarge', {
						max: formatMb(MAX_TOTAL_MB),
					}),
					'error'
				);
				break;
			}
			accepted.push(file);
			currentCount += 1;
			currentBytes += file.size;
		}
		if (accepted.length > 0) uploader.addFiles(accepted);
	}

	// Inline body images: their bytes live in the SAME draft attachment store as
	// files (uploaded via generateUploadUrl + addAttachment) but flagged
	// `isInline` with a Content-ID, and they are NOT surfaced in the attachment
	// row (they render in the body). Tracked here by contentId so the editor can
	// drop the pending part when the user deletes the image from the body.
	const inlineParts = ref<Array<{ contentId: string; storageId: string }>>([]);
	let tornDown = false;

	function newContentId(): string {
		const rand =
			typeof crypto !== 'undefined' && 'randomUUID' in crypto
				? crypto.randomUUID().replace(/-/g, '')
				: Math.random().toString(36).slice(2) + Date.now().toString(36);
		return `${rand}${INLINE_CONTENT_ID_SUFFIX}`;
	}

	/**
	 * The image as mail apps can show it: a format some of them do not is redrawn
	 * as a PNG or JPEG. One that cannot be is embedded as it is, with a warning.
	 */
	async function mailSafeImage(file: File): Promise<File> {
		if (!unsafeEmailImageFormat(file.type)) return file;
		const { toEmailImage } = await import('~/utils/emailImage');
		const image = await toEmailImage(file, file.name);
		if (image.ok) return image.file;
		showToast(
			t(`shared.useEmailImageCopy.${image.reason === 'animated' ? 'animated' : 'notConverted'}`, {
				filename: file.name,
			}),
			'warning'
		);
		return file;
	}

	/**
	 * Convert, downscale, upload and attach an image as an INLINE part, returning the
	 * `contentId` + an ephemeral preview object-URL the editor inserts as the
	 * `<img>` src (rewritten to `cid:` at send time). Returns null on any failure
	 * so the editor simply inserts nothing rather than breaking the compose flow.
	 */
	async function addInlineImage(
		file: File
	): Promise<{ contentId: string; previewUrl: string } | null> {
		if (!file.type.startsWith('image/')) return null;
		const id = await opts.ensureDraft();
		if (!id) return null;

		const image = await mailSafeImage(file);
		// Downscaling redraws a picture, which would turn an animated one into a
		// still after saying that it stays as it is.
		const scaled = unsafeEmailImageFormat(image.type) ? image : await downscaleImageFile(image);
		if (scaled.size > MAX_ATTACHMENT_BYTES) {
			showToast(
				t('shared.postbox.usePostboxComposeAttachments.tooLarge', {
					filename: file.name,
					max: formatMb(MAX_ATTACHMENT_MB),
				}),
				'error'
			);
			return null;
		}

		uploadingCount.value += 1;
		// Mint, transfer and attach are one save: hold any slow-save episode
		// open until the image is on the draft (see lib/pendingOperations.ts).
		const release = holdPendingWork();
		let attached = false;
		try {
			const url = await generateUploadUrl.run({});
			if (!url.ok) return null;
			const contentType = scaled.type || 'image/jpeg';
			const res = await fetch(url.result, {
				method: 'POST',
				headers: { 'Content-Type': contentType },
				body: scaled,
			});
			// A response without a usable storage id is a failed upload: nothing
			// may be attached under it.
			const storageId = res.ok ? uploadedStorageId(await res.json().catch(() => undefined)) : null;
			if (storageId === null) {
				showToast(
					t('shared.postbox.usePostboxComposeAttachments.uploadFailed', { filename: file.name }),
					'error'
				);
				return null;
			}
			// The composer closed meanwhile: bind nothing. The unbound upload
			// expires and the abandoned-uploads sweep deletes it.
			if (tornDown) return null;
			const contentId = newContentId();
			const result = await addAttachmentOp.run({
				draftId: id,
				storageId,
				filename: scaled.name,
				contentType,
				size: scaled.size,
				isInline: true,
				contentId,
			});
			if (!result.ok || !result.result.ok) return null;
			attached = true;
			inlineParts.value = [...inlineParts.value, { contentId, storageId }];
			return { contentId, previewUrl: URL.createObjectURL(scaled) };
		} finally {
			// A composer closed meanwhile bound nothing on purpose: not a failure.
			release(attached || tornDown);
			uploadingCount.value -= 1;
		}
	}

	/** Drop a pending inline part when its image is deleted from the body. */
	async function removeInlineImage(contentId: string) {
		const part = inlineParts.value.find((p) => p.contentId === contentId);
		if (!part) return;
		const id = opts.draftId.value;
		inlineParts.value = inlineParts.value.filter((p) => p.contentId !== contentId);
		if (!id) return;
		await removeAttachmentOp.run({
			draftId: id,
			storageId: part.storageId as Id<'_storage'>,
		});
	}

	// ── Share as link instead (idea 10) ──────────────────────────────────────
	const shareAttachmentOp = useBackendOperation(
		api.mail.attachmentSharesActions.shareDraftAttachment,
		{ label: () => t('shared.postbox.usePostboxComposeAttachments.shareOperation') }
	);

	/**
	 * Swap one committed attachment for an expiring link in the body.
	 *
	 * The server owns the swap — it detaches the part and creates the share in
	 * one transaction after the malware scan — so this only mirrors the result
	 * locally: drop the chip, append the block. If the scan refuses the file,
	 * the chip stays exactly where it was and the user is told why, because the
	 * alternative (a silently vanished attachment) is far worse than a bounce.
	 */
	async function shareAsLink(storageId: string): Promise<boolean> {
		const id = opts.draftId.value;
		if (!id || opts.bodyLocked?.()) return false;
		const attachment = attachments.value.find((a) => a.storageId === storageId);
		if (!attachment) return false;

		const outcome = await shareAttachmentOp.run({
			draftId: id,
			storageId: storageId as Id<'_storage'>,
		});
		if (!outcome.ok) return false;
		const share = outcome.result;
		if (!share.ok) {
			// Two different refusals, two different sentences: the scanner found
			// malware, or the file-type gate will not pass this type through.
			// Telling someone their spreadsheet is infected because a policy
			// refused its type is the kind of false alarm that stops being read.
			const key =
				share.reason === 'refused'
					? 'shared.postbox.usePostboxComposeAttachments.shareRefused'
					: 'shared.postbox.usePostboxComposeAttachments.shareInfected';
			showToast(t(key, { filename: share.filename }), 'error');
			return false;
		}

		if (opts.bodyHtml) {
			opts.bodyHtml.value = appendShareLinkBlock(
				opts.bodyHtml.value,
				shareLinkBlockHtml({
					url: share.url,
					filename: share.filename,
					heading: t('shared.postbox.usePostboxComposeAttachments.shareBlockHeading'),
					meta: t('shared.postbox.usePostboxComposeAttachments.shareBlockMeta', {
						size: formatCompactFileSize(share.size),
						date: formatDate(share.expiresAt, 'medium', locale.value),
					}),
				})
			);
		}

		attachments.value = attachments.value.filter((a) => a.storageId !== storageId);
		const thumb = thumbUrls.get(storageId);
		if (thumb) {
			URL.revokeObjectURL(thumb);
			thumbUrls.delete(storageId);
		}
		showToast(
			t('shared.postbox.usePostboxComposeAttachments.shareDone', { filename: share.filename }),
			'success'
		);
		return true;
	}

	async function removeAttachment(storageId: string) {
		const id = opts.draftId.value;
		if (!id) return;
		const result = await removeAttachmentOp.run({
			draftId: id,
			storageId: storageId as Id<'_storage'>,
		});
		if (!result.ok || !result.result?.ok) return;
		attachments.value = attachments.value.filter((a) => a.storageId !== storageId);
		const thumb = thumbUrls.get(storageId);
		if (thumb) {
			URL.revokeObjectURL(thumb);
			thumbUrls.delete(storageId);
		}
	}

	// Release outstanding object URLs when the composer is torn down.
	onUnmounted(() => {
		tornDown = true;
		uploader.dispose();
		for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
		thumbUrls.clear();
	});

	return {
		attachments,
		uploads,
		isUploading,
		attachmentSizeMeter,
		thumbUrlFor,
		addFiles,
		removeAttachment,
		shareAsLink,
		isSharing: shareAttachmentOp.isLoading,
		cancelUpload: (id: string) => {
			if (!expected.remove(id)) uploader.cancel(id);
		},
		retryUpload: (id: string) => {
			if (!expected.retry(id)) uploader.retry(id);
		},
		addInlineImage,
		removeInlineImage,
	};
}
