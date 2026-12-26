/**
 * Marketing templates (`/api/v1/templates`), the block edits templates and
 * transactional emails share, and preview links. Plain TypeScript, re-exported
 * by `types.ts`; see there for why.
 *
 * Every response object here may gain fields in a later release. A client
 * reads the fields it knows and ignores the rest.
 */

import type {
	ContentIssue,
	EmailBlock,
	EmailBlockInput,
	TransactionalEmailWriteResult,
	TranslatedBlockText,
} from './templateTypes';

/** Where a template stands. */
export const TEMPLATE_STATUSES = ['draft', 'published'] as const;

/** Where a template stands. */
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

/** Which kind of email a template is the starting point of. */
export const TEMPLATE_KINDS = ['marketing', 'transactional'] as const;

/** Which kind of email a template is the starting point of. The API creates `marketing` ones. */
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

/** One language of a template: its subject, preview text and the translated text of each block. */
export interface TemplateTranslation {
	/** The subject in this language, or `null` to use the default subject. */
	subject: string | null;
	/** The preview text in this language, or `null` to use the default one. */
	previewText: string | null;
	/** Each block's translated text, keyed by the block's `id`. */
	blocks: Record<string, TranslatedBlockText>;
}

/** A template translation in a write. */
export interface TemplateTranslationInput {
	subject?: string | null;
	previewText?: string | null;
	blocks?: Record<string, TranslatedBlockText>;
}

/** A template in a list: everything but its content. */
export interface TemplateSummary {
	id: string;
	name: string;
	type: TemplateKind;
	status: TemplateStatus;
	/** The default-language subject. A campaign can override it. */
	subject: string;
	/** The text an inbox shows after the subject. */
	previewText: string;
	/** The language of `subject`, `previewText` and `blocks`. */
	defaultLanguage: string;
	/** Every language the template has, the default language first. */
	languages: string[];
	/**
	 * The content revision. Every write to the content advances it. Send it
	 * back as `If-Match` to refuse a write when someone changed the template
	 * after you read it.
	 */
	revision: number;
	/** ISO 8601 timestamp of the last publish, or `null` while not published. */
	publishedAt: string | null;
	/** ISO 8601 timestamp. */
	createdAt: string;
	/** ISO 8601 timestamp. */
	updatedAt: string;
}

/** A template with its content. A `PUT` to its ID accepts this object as it is. */
export interface Template extends TemplateSummary {
	blocks: EmailBlock[];
	/** The other languages, keyed by language code. */
	translations: Record<string, TemplateTranslation>;
	/**
	 * `true`: the email goes out without dark-mode styles. `false`: with them.
	 * `null`: as the brand kit's `isLightOnly` says.
	 */
	isLightOnly: boolean | null;
}

/**
 * The editable fields of a template. A write replaces all of them: a field
 * left out takes its default, except `isLightOnly`. The text/plain override
 * keeps its value.
 */
export interface TemplateInput {
	name: string;
	/** Defaults to empty. */
	subject?: string;
	/** Defaults to empty. */
	previewText?: string;
	blocks: EmailBlockInput[];
	translations?: Record<string, TemplateTranslationInput>;
	/** Defaults to `en`. Cannot change while the template has translations. */
	defaultLanguage?: string;
	/**
	 * `true` sends the email without dark-mode styles, `false` with them, `null`
	 * as the brand kit's `isLightOnly` says. Left out, the stored choice stays.
	 */
	isLightOnly?: boolean | null;
}

/** What a create or update of a template answers. */
export interface TemplateWriteResult {
	template: Template;
	/** Warnings and notes about the stored content. Errors refuse the write instead. */
	issues: ContentIssue[];
}

/**
 * Where a block goes. Name one place: `before` or `after` another block,
 * `inside` a block that holds blocks, or an `index` at the top level. Without
 * a position the block goes to the end of the email.
 */
export interface BlockPosition {
	/** The id of the block to put it before. */
	before?: string;
	/** The id of the block to put it after. */
	after?: string;
	/** The id of the `columns`, `container`, `hero` or `accordion` block to put it in. */
	inside?: string;
	/**
	 * With `inside`: which of the block's lists, counted from 0. A column of
	 * `columns`, a section of `accordion`; `container` and `hero` have one.
	 * Defaults to 0.
	 */
	list?: number;
	/** Counted from 0, in the list `inside` names or at the top level. Defaults to the end. */
	index?: number;
}

/** Change some fields of a block's `content`; a field set to `null` is removed. */
export interface UpdateBlockOperation {
	op: 'update';
	blockId: string;
	content: Record<string, unknown>;
}

/** Put another block in a block's place. It keeps the id, and with it the translations. */
export interface ReplaceBlockOperation {
	op: 'replace';
	blockId: string;
	block: EmailBlockInput;
}

/** Add blocks. A block without an `id` gets one. */
export interface InsertBlocksOperation {
	op: 'insert';
	blocks: EmailBlockInput[];
	position?: BlockPosition;
}

/** Add the blocks of a saved block. */
export interface InsertSavedBlockOperation {
	op: 'insert_saved_block';
	savedBlockId: string;
	/**
	 * `true` (the default) keeps the copy linked: it follows every later change
	 * of the saved block, and sits at the top level. `false` inserts a copy
	 * that can be edited on its own.
	 */
	linked?: boolean;
	position?: BlockPosition;
}

/** Move a block. A linked saved block moves as a whole. */
export interface MoveBlockOperation {
	op: 'move';
	blockId: string;
	position: BlockPosition;
}

/** Remove a block with everything in it. A linked saved block is removed as a whole. */
export interface RemoveBlockOperation {
	op: 'remove';
	blockId: string;
}

/** Turn a linked saved block into blocks of this email that can be edited on their own. */
export interface DetachBlockOperation {
	op: 'detach';
	blockId: string;
}

/** One edit of an email's blocks. */
export type BlockOperation =
	| UpdateBlockOperation
	| ReplaceBlockOperation
	| InsertBlocksOperation
	| InsertSavedBlockOperation
	| MoveBlockOperation
	| RemoveBlockOperation
	| DetachBlockOperation;

/** Most operations one request takes. */
export const MAX_BLOCK_OPERATIONS = 100;

/**
 * `POST /api/v1/templates/{id}/blocks` and
 * `POST /api/v1/transactional-emails/{slug}/blocks`: edits applied in order,
 * all of them or none.
 */
export interface EditBlocksRequest {
	operations: BlockOperation[];
}

/** What one operation did. */
export interface BlockOperationResult {
	op: string;
	/** The ids of the blocks it changed, added, moved or removed. */
	blockIds: string[];
}

/** What a block edit of a template answers. */
export interface TemplateBlocksResult extends TemplateWriteResult {
	/** One entry per operation, in order. */
	operations: BlockOperationResult[];
}

/** What a block edit of a transactional email answers. */
export interface TransactionalEmailBlocksResult extends TransactionalEmailWriteResult {
	/** One entry per operation, in order. */
	operations: BlockOperationResult[];
}

/** A public page that shows an email as it was when the link was made. */
export interface PreviewLink {
	/** Anyone with this address can open the page until it expires. */
	url: string;
	/** ISO 8601 timestamp. */
	expiresAt: string;
}

/** What deleting a template, transactional email, saved block, campaign or image answers. */
export interface DeletedResource {
	/** The deleted item's ID. */
	id: string;
	deleted: boolean;
}
