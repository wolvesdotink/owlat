'use node';

/**
 * Attachment-suggestion helper for the `draft` step.
 *
 * Split out of `draft/index.ts` (per CONVENTIONS.md "Split only above ~500 LOC"
 * — do NOT baseline frozen debt) and mirroring the sibling matcher in
 * `inbox/attachmentMatch.ts` / orchestration in `inbox/attachmentSuggest.ts`.
 *
 * When the inbound asks for a document ("can you send X" / "see attached") and a
 * contact-scoped `semanticFiles` match exists, this returns the persist-ready
 * `attachmentSuggestions` field so the review gate can offer a one-tap
 * "attach <file>?". Advisory metadata ONLY: it is never turned into a real
 * attachment on the autonomous send path (recipient-lock forbids a new
 * attachment on an unattended reply) — a human confirms it. FAIL-SOFT: any
 * failure resolves to `{}` (no suggestion), exactly today's behaviour.
 */

import type { LlmRootContext } from '../../../lib/llm/requestMeter';
import type { ActionCtx } from '../../../_generated/server';
import type { Doc } from '../../../_generated/dataModel';
import {
	computeAttachmentSuggestions,
	type AttachmentSuggestions,
} from '../../../inbox/attachmentSuggest';

/** Minimal ctx surface — satisfied by the `draft` step's execute ctx. */
type DraftAttachmentCtx = Pick<ActionCtx, 'runAction'>;

/**
 * Compute the persist-ready attachment-suggestion patch for `recordDraftOutput`.
 * Returns `{ attachmentSuggestions }` on a match, else `{}` so the caller can
 * spread it unconditionally. When the owner already answered the attachment
 * question (`ownerAttachment` is set: their pick, or null for "no file"), that
 * answer stands and the search is not run again, so a resumed draft can never
 * swap the owner's file for a different match. Never throws.
 */
export async function draftAttachmentPatch(
	ctx: DraftAttachmentCtx,
	context: string,
	message: Pick<Doc<'inboundMessages'>, 'contactId' | 'threadId'> | null | undefined,
	ownerAttachment?: AttachmentSuggestions | null,
	root?: LlmRootContext
): Promise<{ attachmentSuggestions: AttachmentSuggestions } | Record<string, never>> {
	if (ownerAttachment !== undefined) {
		return ownerAttachment ? { attachmentSuggestions: ownerAttachment } : {};
	}
	const suggestions = await computeAttachmentSuggestions(ctx, {
		context,
		contactId: message?.contactId,
		threadId: message?.threadId,
		root,
	});
	return suggestions ? { attachmentSuggestions: suggestions } : {};
}
