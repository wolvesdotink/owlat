import { BaseResource } from './base';
import type { ApiResponse, CursorPaginatedResponse } from '../types/common';
import { pagePath, revisionHeader, writePath } from '../utils/content';
import type {
	BlockOperation,
	ContentWriteOptions,
	DeletedResource,
	ListTemplatesParams,
	PreviewLink,
	Template,
	TemplateBlocksResult,
	TemplateInput,
	TemplateSummary,
	TemplateWriteResult,
} from '../types/templates';

const BASE_PATH = '/api/v1/templates';

const templatePath = (id: string) => `${BASE_PATH}/${encodeURIComponent(id)}`;

/**
 * Resource for reading and writing the marketing templates campaigns and
 * automations send. Reads need the `templates:read` scope, writes
 * `templates:write`, and publishing or changing a template that is being sent
 * `templates:publish`: a key without that one can only draft.
 */
export class TemplatesResource extends BaseResource {
	/** List the templates, oldest first, a page at a time, without their content. */
	async list(params?: ListTemplatesParams): Promise<CursorPaginatedResponse<TemplateSummary>> {
		const response = await this.http.get<CursorPaginatedResponse<TemplateSummary>>(
			pagePath(BASE_PATH, params)
		);
		return response.data;
	}

	/**
	 * Get a template with its blocks and translations. {@link update} accepts
	 * the result as it is.
	 *
	 * @throws {NotFoundError} If no template has the ID
	 */
	async get(id: string): Promise<Template> {
		const response = await this.http.get<ApiResponse<Template>>(templatePath(id));
		return response.data.data;
	}

	/** Create a marketing template as a draft. */
	async create(params: TemplateInput): Promise<TemplateWriteResult> {
		const response = await this.http.post<ApiResponse<TemplateWriteResult>>(BASE_PATH, params);
		return response.data.data;
	}

	/**
	 * Replace a template's editable fields. A field left out takes its default.
	 * To change one block, use {@link editBlocks}.
	 *
	 * @throws {ConflictError} If `ifRevision` is no longer current (reason `revision_mismatch`)
	 * @throws {InvalidStateError} If the template is published and `whilePublished` is not set
	 */
	async update(
		id: string,
		params: TemplateInput,
		options?: ContentWriteOptions
	): Promise<TemplateWriteResult> {
		const response = await this.http.put<ApiResponse<TemplateWriteResult>>(
			writePath(templatePath(id), options),
			params,
			undefined,
			revisionHeader(options?.ifRevision)
		);
		return response.data.data;
	}

	/**
	 * Change single blocks without sending the rest. The operations are applied
	 * in order, all of them or none.
	 *
	 * @example
	 * ```typescript
	 * const { template } = await owlat.templates.editBlocks(
	 *   id,
	 *   [
	 *     { op: 'update', blockId: 'intro', content: { html: '<p>Hello</p>' } },
	 *     { op: 'insert_saved_block', savedBlockId: footerId },
	 *   ],
	 *   { ifRevision: 4 }
	 * );
	 * ```
	 *
	 * @throws {ValidationError} If an operation names a block or saved block that
	 *   does not exist (`data.operation` is its position in the list)
	 * @throws {ConflictError} If `ifRevision` is no longer current
	 */
	async editBlocks(
		id: string,
		operations: BlockOperation[],
		options?: ContentWriteOptions
	): Promise<TemplateBlocksResult> {
		const response = await this.http.post<ApiResponse<TemplateBlocksResult>>(
			writePath(`${templatePath(id)}/blocks`, options),
			{ operations },
			undefined,
			undefined,
			revisionHeader(options?.ifRevision)
		);
		return response.data.data;
	}

	/** Publish a template. Publishing a published template changes nothing. */
	async publish(id: string, options?: Pick<ContentWriteOptions, 'ifRevision'>): Promise<Template> {
		const response = await this.http.post<ApiResponse<Template>>(
			`${templatePath(id)}/publish`,
			undefined,
			undefined,
			undefined,
			revisionHeader(options?.ifRevision)
		);
		return response.data.data;
	}

	/** Return a template to draft. */
	async unpublish(id: string): Promise<Template> {
		const response = await this.http.post<ApiResponse<Template>>(`${templatePath(id)}/unpublish`);
		return response.data.data;
	}

	/** Make a public link that shows the template as it is now, for someone without an account. */
	async createPreviewLink(id: string): Promise<PreviewLink> {
		const response = await this.http.post<ApiResponse<PreviewLink>>(
			`${templatePath(id)}/preview-link`
		);
		return response.data.data;
	}

	/**
	 * Move a template to Recently deleted, where it can be restored in the app for 30 days.
	 *
	 * @throws {InvalidStateError} If a scheduled or sending campaign uses it (reason `template_in_use`)
	 */
	async delete(id: string): Promise<DeletedResource> {
		const response = await this.http.delete<ApiResponse<DeletedResource>>(templatePath(id));
		return response.data.data;
	}
}
