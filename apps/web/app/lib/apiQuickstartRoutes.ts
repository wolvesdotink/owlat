/**
 * The rows of the API quickstart table (Settings → API → quickstart): every
 * public `/api/v1` route this instance serves, grouped by path.
 *
 * The routes are registered in `apps/api/convex/publicApi/v1Http.ts` and
 * `contentRoutes.ts`, and described in `packages/public-contract/src/operations.ts`
 * and the `*Operations.ts` modules next to it; a test compares the table with
 * both, so a route added there fails until it has a row here.
 * A path parameter is written `:name`; everything from the first `:` on is the
 * part the router matches by prefix.
 *
 * Pure: no Vue, no Nuxt.
 */
export interface ApiQuickstartRoute {
	methods: readonly ('GET' | 'POST' | 'PUT' | 'DELETE')[];
	path: string;
	/** The description's message key under `dashboard.admin.team.api.docs.endpoints`. */
	key: string;
}

export const API_QUICKSTART_ROUTES: readonly ApiQuickstartRoute[] = [
	{ methods: ['GET', 'POST'], path: '/api/v1/contacts', key: 'contacts' },
	{ methods: ['GET', 'PUT', 'DELETE'], path: '/api/v1/contacts/:id', key: 'contact' },
	{ methods: ['POST'], path: '/api/v1/events', key: 'events' },
	{ methods: ['GET', 'POST'], path: '/api/v1/transactional', key: 'transactional' },
	{ methods: ['POST'], path: '/api/v1/transactional/dry-run', key: 'transactionalDryRun' },
	{ methods: ['GET'], path: '/api/v1/transactional/:sendId', key: 'transactionalSend' },
	{ methods: ['GET', 'POST'], path: '/api/v1/transactional-emails', key: 'transactionalEmails' },
	{
		methods: ['GET', 'PUT', 'DELETE'],
		path: '/api/v1/transactional-emails/:slug',
		key: 'transactionalEmail',
	},
	{
		methods: ['POST'],
		path: '/api/v1/transactional-emails/:slug/blocks',
		key: 'transactionalEmailBlocks',
	},
	{
		methods: ['POST'],
		path: '/api/v1/transactional-emails/:slug/publish',
		key: 'transactionalEmailPublish',
	},
	{
		methods: ['POST'],
		path: '/api/v1/transactional-emails/:slug/unpublish',
		key: 'transactionalEmailUnpublish',
	},
	{
		methods: ['POST'],
		path: '/api/v1/transactional-emails/:slug/preview-link',
		key: 'transactionalEmailPreviewLink',
	},
	{ methods: ['GET', 'POST'], path: '/api/v1/templates', key: 'templates' },
	{ methods: ['GET', 'PUT', 'DELETE'], path: '/api/v1/templates/:id', key: 'template' },
	{ methods: ['POST'], path: '/api/v1/templates/:id/blocks', key: 'templateBlocks' },
	{ methods: ['POST'], path: '/api/v1/templates/:id/publish', key: 'templatePublish' },
	{ methods: ['POST'], path: '/api/v1/templates/:id/unpublish', key: 'templateUnpublish' },
	{ methods: ['POST'], path: '/api/v1/templates/:id/preview-link', key: 'templatePreviewLink' },
	{ methods: ['GET', 'POST'], path: '/api/v1/saved-blocks', key: 'savedBlocks' },
	{ methods: ['GET', 'PUT', 'DELETE'], path: '/api/v1/saved-blocks/:id', key: 'savedBlock' },
	{ methods: ['GET', 'POST'], path: '/api/v1/campaigns', key: 'campaigns' },
	{ methods: ['GET', 'PUT', 'DELETE'], path: '/api/v1/campaigns/:id', key: 'campaign' },
	{ methods: ['GET', 'POST'], path: '/api/v1/media', key: 'media' },
	{ methods: ['DELETE'], path: '/api/v1/media/:id', key: 'mediaAsset' },
	{ methods: ['POST'], path: '/api/v1/render', key: 'render' },
	{ methods: ['GET', 'PUT'], path: '/api/v1/brand-kit', key: 'brandKit' },
	{ methods: ['GET'], path: '/api/v1/status', key: 'status' },
	{ methods: ['GET'], path: '/api/v1/domains', key: 'domains' },
	{ methods: ['POST'], path: '/api/v1/domains/:domain/verify', key: 'domainVerify' },
	{ methods: ['GET'], path: '/api/v1/limits', key: 'limits' },
	{ methods: ['GET'], path: '/api/v1/topics', key: 'topics' },
	{ methods: ['POST'], path: '/api/v1/topics/:topicId/contacts', key: 'topicContactAdd' },
	{
		methods: ['DELETE'],
		path: '/api/v1/topics/:topicId/contacts/:emailOrId',
		key: 'topicContactRemove',
	},
	{ methods: ['GET'], path: '/api/v1/health', key: 'health' },
	{ methods: ['GET'], path: '/api/v1/openapi.json', key: 'openapi' },
	{ methods: ['GET'], path: '/api/v1/schemas/blocks.json', key: 'blockSchema' },
];
