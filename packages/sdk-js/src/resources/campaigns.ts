import { BaseResource } from './base';
import type { ApiResponse, CursorPaginatedResponse } from '../types/common';
import type {
	Campaign,
	CreateCampaignRequest,
	ListCampaignsParams,
	UpdateCampaignRequest,
} from '../types/campaigns';
import type { DeletedResource } from '../types/templates';
import { pagePath } from '../utils/content';

const BASE_PATH = '/api/v1/campaigns';

const campaignPath = (id: string) => `${BASE_PATH}/${encodeURIComponent(id)}`;

/**
 * Resource for preparing campaigns. Reads need the `campaigns:read` scope,
 * writes `campaigns:write`. Only drafts can be changed, and nothing here
 * schedules or sends one: a person does that in the app.
 */
export class CampaignsResource extends BaseResource {
	/** List the campaigns, the most recently changed first, a page at a time. */
	async list(params?: ListCampaignsParams): Promise<CursorPaginatedResponse<Campaign>> {
		const response = await this.http.get<CursorPaginatedResponse<Campaign>>(
			pagePath(BASE_PATH, params)
		);
		return response.data;
	}

	/** @throws {NotFoundError} If no campaign has the ID */
	async get(id: string): Promise<Campaign> {
		const response = await this.http.get<ApiResponse<Campaign>>(campaignPath(id));
		return response.data.data;
	}

	/**
	 * Create a campaign as a draft.
	 *
	 * @throws {ForbiddenError} If the workspace does not allow `fromEmail` as a
	 *   sender (reason `sender_not_allowed`)
	 */
	async create(params: CreateCampaignRequest): Promise<Campaign> {
		const response = await this.http.post<ApiResponse<Campaign>>(BASE_PATH, params);
		return response.data.data;
	}

	/**
	 * Change a draft. A field left out keeps its value, `null` clears it.
	 *
	 * @throws {InvalidStateError} If the campaign is not a draft (reason `campaign_not_draft`)
	 */
	async update(id: string, params: UpdateCampaignRequest): Promise<Campaign> {
		const response = await this.http.put<ApiResponse<Campaign>>(campaignPath(id), params);
		return response.data.data;
	}

	/** Move a draft to Recently deleted, where it can be restored in the app for 30 days. */
	async delete(id: string): Promise<DeletedResource> {
		const response = await this.http.delete<ApiResponse<DeletedResource>>(campaignPath(id));
		return response.data.data;
	}
}
