/**
 * The operations of `/api/v1/campaigns` and `/api/v1/media`, spliced into the
 * table in `./operations.ts`.
 *
 * No operation schedules or sends a campaign: a person does that in the app,
 * so an API key can prepare a send to thousands of people but never start it.
 */

import {
	campaignSchema,
	createCampaignRequestSchema,
	mediaAssetSchema,
	updateCampaignRequestSchema,
	uploadMediaRequestSchema,
} from './campaigns';
import { deletedResourceSchema } from './marketingTemplates';
import { WRITE_REFUSAL_REASONS } from './types';
import {
	CAMPAIGN_ID,
	MEDIA_ID,
	PAGE_CURSOR,
	PAGE_LIMIT,
	type PublicOperation,
} from './operationShape';

const DELETED = {
	status: 200,
	description: 'It is deleted.',
	name: 'DeletedResource',
	data: deletedResourceSchema,
	paginated: false,
} as const;

const campaignAnswer = (status: number, description: string) =>
	({ status, description, name: 'Campaign', data: campaignSchema, paginated: false }) as const;

export const CAMPAIGN_AND_MEDIA_OPERATIONS = [
	{
		operationId: 'listCampaigns',
		method: 'GET',
		path: '/api/v1/campaigns',
		tag: 'Campaigns',
		summary: 'List the campaigns, the most recently changed first, a page at a time.',
		scope: 'campaigns:read',
		pathParameters: [],
		queryParameters: [PAGE_LIMIT, PAGE_CURSOR],
		idempotent: false,
		request: null,
		success: {
			status: 200,
			description: 'One page of campaigns.',
			name: 'Campaign',
			data: campaignSchema,
			paginated: 'cursor',
		},
		errors: [],
		reasons: ['feature_disabled'],
	},
	{
		operationId: 'createCampaign',
		method: 'POST',
		path: '/api/v1/campaigns',
		tag: 'Campaigns',
		summary:
			'Create a campaign as a draft. The API cannot schedule or send it: a person reviews and sends it in the app.',
		scope: 'campaigns:write',
		pathParameters: [],
		queryParameters: [],
		idempotent: false,
		request: { name: 'CreateCampaignRequest', schema: createCampaignRequestSchema },
		success: campaignAnswer(201, 'The created draft.'),
		errors: [422],
		reasons: [
			'feature_disabled',
			'sender_not_allowed',
			'template_write_rate_limited',
			...WRITE_REFUSAL_REASONS,
		],
	},
	{
		operationId: 'getCampaign',
		method: 'GET',
		path: '/api/v1/campaigns/{id}',
		tag: 'Campaigns',
		summary: 'Get a campaign.',
		scope: 'campaigns:read',
		pathParameters: [CAMPAIGN_ID],
		queryParameters: [],
		idempotent: false,
		request: null,
		success: campaignAnswer(200, 'The campaign.'),
		errors: [404],
		reasons: ['feature_disabled'],
	},
	{
		operationId: 'updateCampaign',
		method: 'PUT',
		path: '/api/v1/campaigns/{id}',
		tag: 'Campaigns',
		summary:
			'Change a draft campaign. Send only the fields to change: a field left out keeps its value and null clears it. A campaign that is scheduled, sending or sent is refused.',
		scope: 'campaigns:write',
		pathParameters: [CAMPAIGN_ID],
		queryParameters: [],
		idempotent: false,
		request: { name: 'UpdateCampaignRequest', schema: updateCampaignRequestSchema },
		success: campaignAnswer(200, 'The stored draft.'),
		errors: [404, 422],
		reasons: [
			'feature_disabled',
			'campaign_not_draft',
			'sender_not_allowed',
			'template_write_rate_limited',
			...WRITE_REFUSAL_REASONS,
		],
	},
	{
		operationId: 'deleteCampaign',
		method: 'DELETE',
		path: '/api/v1/campaigns/{id}',
		tag: 'Campaigns',
		summary:
			'Move a draft campaign to Recently deleted, where it can be restored in the app for 30 days.',
		scope: 'campaigns:write',
		pathParameters: [CAMPAIGN_ID],
		queryParameters: [],
		idempotent: false,
		request: null,
		success: DELETED,
		errors: [404, 422],
		reasons: [
			'feature_disabled',
			'campaign_not_draft',
			'template_write_rate_limited',
			...WRITE_REFUSAL_REASONS,
		],
	},
	{
		operationId: 'listMedia',
		method: 'GET',
		path: '/api/v1/media',
		tag: 'Media',
		summary:
			'List the files of the media library, newest first, a page at a time. A page can hold fewer entries than the limit; read on until isDone.',
		scope: 'media:read',
		pathParameters: [],
		queryParameters: [PAGE_LIMIT, PAGE_CURSOR],
		idempotent: false,
		request: null,
		success: {
			status: 200,
			description: 'One page of files.',
			name: 'MediaAsset',
			data: mediaAssetSchema,
			paginated: 'cursor',
		},
		errors: [],
		reasons: [],
	},
	{
		operationId: 'uploadMedia',
		method: 'POST',
		path: '/api/v1/media',
		tag: 'Media',
		summary:
			"Upload an image to the media library. Use the answer's url as the src of an image block.",
		scope: 'media:write',
		pathParameters: [],
		queryParameters: [],
		idempotent: false,
		request: { name: 'UploadMediaRequest', schema: uploadMediaRequestSchema },
		success: {
			status: 201,
			description: 'The stored image.',
			name: 'MediaAsset',
			data: mediaAssetSchema,
			paginated: false,
		},
		errors: [422],
		reasons: ['invalid_image', 'template_write_rate_limited', ...WRITE_REFUSAL_REASONS],
	},
	{
		operationId: 'deleteMedia',
		method: 'DELETE',
		path: '/api/v1/media/{id}',
		tag: 'Media',
		summary:
			'Delete a file of the media library for good. A file that an email, a saved block or the brand kit still shows is refused with media_in_use.',
		scope: 'media:write',
		pathParameters: [MEDIA_ID],
		queryParameters: [],
		idempotent: false,
		request: null,
		success: DELETED,
		errors: [404, 422],
		reasons: ['media_in_use', 'template_write_rate_limited', ...WRITE_REFUSAL_REASONS],
	},
] as const satisfies readonly PublicOperation[];
