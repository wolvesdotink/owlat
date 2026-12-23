import type { ListQuery } from '@owlat/public-contract';

export type {
	Campaign,
	CampaignAudience,
	CampaignStatus,
	CreateCampaignRequest,
	UpdateCampaignRequest,
} from '@owlat/public-contract';

/** Page size and cursor for listing campaigns. */
export type ListCampaignsParams = Omit<ListQuery, 'search'>;
