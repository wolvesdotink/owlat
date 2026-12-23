import type { ListQuery } from '@owlat/public-contract';

export type {
	BlockOperation,
	BlockOperationResult,
	BlockPosition,
	ContentIssue,
	ContentIssueSeverity,
	CreateTransactionalEmailRequest,
	DeletedResource,
	DetachBlockOperation,
	EditBlocksRequest,
	EmailBlock,
	EmailBlockInput,
	EmailHealth,
	EmailHealthRecommendation,
	EmailHtmlAnalysis,
	EmailTranslation,
	EmailTranslationInput,
	InsertBlocksOperation,
	InsertSavedBlockOperation,
	MoveBlockOperation,
	PreviewLink,
	PutTransactionalEmailRequest,
	RemoveBlockOperation,
	RenderKind,
	RenderRequest,
	RenderResult,
	ReplaceBlockOperation,
	SavedBlock,
	SavedBlockInput,
	SavedBlockSummary,
	SavedBlockWriteResult,
	Template,
	TemplateBlocksResult,
	TemplateInput,
	TemplateKind,
	TemplateStatus,
	TemplateSummary,
	TemplateTranslation,
	TemplateTranslationInput,
	TemplateVariableType,
	TemplateWriteRefusalReason,
	TemplateWriteResult,
	RenderRefusalReason,
	TransactionalEmail,
	TransactionalEmailBlocksResult,
	TransactionalEmailInput,
	TransactionalEmailStatus,
	TransactionalEmailSummary,
	TransactionalEmailWriteResult,
	TranslatedBlockText,
	UpdateBlockOperation,
} from '@owlat/public-contract';

/** Page size and cursor for listing templates, transactional emails or saved blocks. */
export type ListTemplatesParams = Omit<ListQuery, 'search'>;

/** Options of a write to a template or a transactional email. */
export interface ContentWriteOptions {
	/**
	 * The `revision` of the email the write was built on, from a read. The
	 * server refuses the write with a `ConflictError` (reason
	 * `revision_mismatch`) when the email changed since, for example in the
	 * editor.
	 */
	ifRevision?: number;
	/**
	 * Change a published email in place. The change goes live at once, and
	 * content that is being sent is scanned first. Needs the
	 * `templates:publish` scope. Without it a published email is refused with an
	 * `InvalidStateError` (reason `email_published`).
	 */
	whilePublished?: boolean;
}

/** Options of a write to a transactional email. */
export type TransactionalEmailWriteOptions = ContentWriteOptions;
