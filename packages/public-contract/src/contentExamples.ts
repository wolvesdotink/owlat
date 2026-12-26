/**
 * The examples of the marketing template, block edit, campaign and media
 * operations, spread into `OPERATION_EXAMPLES` (`./examples.ts`), which says
 * what every example must hold.
 */

import type { OperationExample } from './examples';
import type {
	ApiResponse,
	Campaign,
	CreateCampaignRequest,
	CursorPaginatedResponse,
	DeletedResource,
	EditBlocksRequest,
	MediaAsset,
	PreviewLink,
	Template,
	TemplateBlocksResult,
	TemplateInput,
	TemplateSummary,
	TemplateWriteResult,
	TransactionalEmail,
	TransactionalEmailBlocksResult,
	UpdateCampaignRequest,
	UploadMediaRequest,
} from './types';

const SUMMARY: TemplateSummary = {
	id: 'k97tmp4kq2n3v8r5s6d1f0g9h7j3k2m1',
	name: 'Spring newsletter',
	type: 'marketing',
	status: 'draft',
	subject: 'Spring is here',
	previewText: 'New arrivals and a small gift',
	defaultLanguage: 'en',
	languages: ['en', 'de'],
	revision: 4,
	publishedAt: null,
	createdAt: '2026-11-02T09:00:00.000Z',
	updatedAt: '2026-11-03T14:30:00.000Z',
};

const TEXT_BLOCK = {
	id: 'intro',
	type: 'text',
	content: { html: '<p>Hello {{firstName}}</p>', blockType: 'paragraph' },
};

const TEMPLATE: Template = {
	...SUMMARY,
	blocks: [TEXT_BLOCK],
	translations: {
		de: {
			subject: 'Der Frühling ist da',
			previewText: 'Neues und ein kleines Geschenk',
			blocks: { intro: { html: '<p>Hallo {{firstName}}</p>' } },
		},
	},
	isLightOnly: null,
};

const PUBLISHED: Template = {
	...TEMPLATE,
	status: 'published',
	publishedAt: '2026-11-03T15:00:00.000Z',
};

const TEMPLATE_BODY: TemplateInput = {
	name: TEMPLATE.name,
	subject: TEMPLATE.subject,
	previewText: TEMPLATE.previewText,
	blocks: TEMPLATE.blocks,
	translations: TEMPLATE.translations,
	defaultLanguage: 'en',
	isLightOnly: null,
};

const LINKED_BLOCK = {
	id: 'group-a1-footer',
	type: 'text',
	content: { html: '<p>Example Shop GmbH</p>' },
	savedBlockRef: {
		blockId: 'k57sb4kq2n3v8r5s6d1f0g9h7j3k2m1a',
		groupId: 'group-a1',
		blockName: 'Footer',
	},
};

const EDIT_BLOCKS: EditBlocksRequest = {
	operations: [
		{ op: 'update', blockId: 'intro', content: { html: '<p>Hello {{firstName}}</p>' } },
		{
			op: 'insert_saved_block',
			savedBlockId: LINKED_BLOCK.savedBlockRef.blockId,
			linked: true,
			position: { after: 'intro' },
		},
	],
};

const EDIT_RESULTS = [
	{ op: 'update', blockIds: ['intro'] },
	{ op: 'insert_saved_block', blockIds: [LINKED_BLOCK.id] },
];

const EMAIL: TransactionalEmail = {
	id: 'k97em4kq2n3v8r5s6d1f0g9h7j3k2m1a',
	slug: 'welcome',
	name: 'Welcome',
	status: 'draft',
	subject: 'Welcome',
	defaultLanguage: 'en',
	languages: ['en'],
	revision: 2,
	publishedAt: null,
	createdAt: '2026-11-02T09:00:00.000Z',
	updatedAt: '2026-11-03T14:30:00.000Z',
	blocks: [TEXT_BLOCK, LINKED_BLOCK],
	translations: {},
	dataVariablesSchema: { firstName: 'string' },
	dataVariableExamples: { firstName: 'Ada' },
	showUnsubscribe: false,
	isLightOnly: null,
};

const CAMPAIGN: Campaign = {
	id: 'k97cmp4kq2n3v8r5s6d1f0g9h7j3k2m1',
	name: 'Spring launch',
	status: 'draft',
	pause: null,
	restCancelled: null,
	templateId: SUMMARY.id,
	subject: 'Spring is here',
	fromName: 'Example Shop',
	fromEmail: 'news@example.com',
	replyTo: 'hello@example.com',
	audience: { kind: 'topic', topicId: 'k57tp4kq2n3v8r5s6d1f0g9h7j3k2m1a' },
	scheduledAt: null,
	sentAt: null,
	createdAt: '2026-11-02T09:00:00.000Z',
	updatedAt: '2026-11-03T14:30:00.000Z',
};

const CAMPAIGN_BODY = {
	name: CAMPAIGN.name,
	templateId: SUMMARY.id,
	subject: 'Spring is here',
	fromName: 'Example Shop',
	fromEmail: 'news@example.com',
	replyTo: 'hello@example.com',
	audience: { kind: 'topic', topicId: 'k57tp4kq2n3v8r5s6d1f0g9h7j3k2m1a' },
} satisfies Required<CreateCampaignRequest>;

const ASSET: MediaAsset = {
	id: 'k97md4kq2n3v8r5s6d1f0g9h7j3k2m1a',
	filename: 'spring.png',
	contentType: 'image/png',
	size: 68,
	url: 'https://files.owlat.example/spring.png',
	alt: 'Tulips in a vase',
	createdAt: '2026-11-02T09:00:00.000Z',
};

const PAGINATION = { limit: 25, cursor: null, isDone: true };

const deleted = (id: string) => ({
	response: { data: { id, deleted: true } } satisfies ApiResponse<DeletedResource>,
});

const PREVIEW = {
	response: {
		data: {
			url: 'https://owlat.example/share?token=example-example-example',
			expiresAt: '2026-11-05T14:30:00.000Z',
		},
	} satisfies ApiResponse<PreviewLink>,
};

export const CONTENT_EXAMPLES = {
	listTemplates: {
		response: {
			data: [SUMMARY],
			pagination: PAGINATION,
		} satisfies CursorPaginatedResponse<TemplateSummary>,
	},
	createTemplate: {
		request: TEMPLATE_BODY,
		response: {
			data: { template: TEMPLATE, issues: [] },
		} satisfies ApiResponse<TemplateWriteResult>,
	},
	getTemplate: { response: { data: TEMPLATE } satisfies ApiResponse<Template> },
	updateTemplate: {
		request: TEMPLATE_BODY,
		response: {
			data: { template: TEMPLATE, issues: [] },
		} satisfies ApiResponse<TemplateWriteResult>,
	},
	deleteTemplate: deleted(SUMMARY.id),
	editTemplateBlocks: {
		request: EDIT_BLOCKS,
		response: {
			data: {
				template: { ...TEMPLATE, revision: 5, blocks: [TEXT_BLOCK, LINKED_BLOCK] },
				issues: [],
				operations: EDIT_RESULTS,
			},
		} satisfies ApiResponse<TemplateBlocksResult>,
	},
	publishTemplate: { response: { data: PUBLISHED } satisfies ApiResponse<Template> },
	unpublishTemplate: { response: { data: TEMPLATE } satisfies ApiResponse<Template> },
	createTemplatePreviewLink: PREVIEW,
	deleteTransactionalEmail: deleted(EMAIL.id),
	editTransactionalEmailBlocks: {
		request: EDIT_BLOCKS,
		response: {
			data: { email: EMAIL, issues: [], operations: EDIT_RESULTS },
		} satisfies ApiResponse<TransactionalEmailBlocksResult>,
	},
	createTransactionalEmailPreviewLink: PREVIEW,
	deleteSavedBlock: deleted(LINKED_BLOCK.savedBlockRef.blockId),
	listCampaigns: {
		response: {
			data: [CAMPAIGN],
			pagination: PAGINATION,
		} satisfies CursorPaginatedResponse<Campaign>,
	},
	createCampaign: {
		request: CAMPAIGN_BODY,
		response: { data: CAMPAIGN } satisfies ApiResponse<Campaign>,
	},
	getCampaign: { response: { data: CAMPAIGN } satisfies ApiResponse<Campaign> },
	updateCampaign: {
		request: CAMPAIGN_BODY satisfies UpdateCampaignRequest,
		response: { data: CAMPAIGN } satisfies ApiResponse<Campaign>,
	},
	deleteCampaign: deleted(CAMPAIGN.id),
	listMedia: {
		response: {
			data: [ASSET],
			pagination: PAGINATION,
		} satisfies CursorPaginatedResponse<MediaAsset>,
	},
	uploadMedia: {
		request: {
			filename: ASSET.filename,
			contentType: 'image/png',
			contentBase64: 'iVBORw0KGgo=',
			alt: 'Tulips in a vase',
		} satisfies Required<UploadMediaRequest>,
		response: { data: ASSET } satisfies ApiResponse<MediaAsset>,
	},
	deleteMedia: deleted(ASSET.id),
} satisfies Record<string, OperationExample>;
