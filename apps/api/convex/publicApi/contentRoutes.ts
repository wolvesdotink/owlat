/**
 * The `/api/v1` routes that read and write email content and what goes with
 * it: transactional emails, marketing templates, saved blocks, rendering, the
 * brand kit, campaigns and media. `v1Http.ts` registers them with the rest.
 *
 * Every path is written out, as in `v1Http.ts` and for its reason.
 */

import type { HttpRouter } from 'convex/server';
import { handleCors } from '../auth/apiAuthHttp';
import { getBrandKit, updateBrandKit } from './brandKitHttp';
import {
	createCampaign,
	deleteCampaign,
	getCampaign,
	listCampaigns,
	updateCampaign,
} from './campaignsHttp';
import { deleteMedia, listMedia, uploadMedia } from './mediaHttp';
import { renderEmail } from './renderHttp';
import {
	createSavedBlock,
	deleteSavedBlock,
	getSavedBlock,
	listSavedBlocks,
	updateSavedBlock,
} from './savedBlocksHttp';
import {
	actOnTemplate,
	createTemplate,
	deleteTemplate,
	getTemplate,
	listTemplates,
	updateTemplate,
} from './templatesHttp';
import {
	actOnTransactionalEmail,
	createTransactionalEmail,
	deleteTransactionalEmail,
	getTransactionalEmail,
	listTransactionalEmails,
	putTransactionalEmail,
} from './transactionalEmailsHttp';

export function registerContentRoutes(http: HttpRouter): void {
	// ============ TRANSACTIONAL EMAILS ============

	http.route({
		path: '/api/v1/transactional-emails',
		method: 'OPTIONS',
		handler: handleCors,
	});

	http.route({
		pathPrefix: '/api/v1/transactional-emails/',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// GET /api/v1/transactional-emails - List transactional emails
	http.route({
		path: '/api/v1/transactional-emails',
		method: 'GET',
		handler: listTransactionalEmails,
	});

	// POST /api/v1/transactional-emails - Create a transactional email
	http.route({
		path: '/api/v1/transactional-emails',
		method: 'POST',
		handler: createTransactionalEmail,
	});

	// GET /api/v1/transactional-emails/{slug} - One transactional email
	http.route({
		pathPrefix: '/api/v1/transactional-emails/',
		method: 'GET',
		handler: getTransactionalEmail,
	});

	// PUT /api/v1/transactional-emails/{slug} - Create or replace by slug
	http.route({
		pathPrefix: '/api/v1/transactional-emails/',
		method: 'PUT',
		handler: putTransactionalEmail,
	});

	// POST /api/v1/transactional-emails/{slug}/publish, /unpublish, /blocks and /preview-link
	http.route({
		pathPrefix: '/api/v1/transactional-emails/',
		method: 'POST',
		handler: actOnTransactionalEmail,
	});

	// DELETE /api/v1/transactional-emails/{slug} - Delete a transactional email
	http.route({
		pathPrefix: '/api/v1/transactional-emails/',
		method: 'DELETE',
		handler: deleteTransactionalEmail,
	});

	// ============ MARKETING TEMPLATES ============

	http.route({
		path: '/api/v1/templates',
		method: 'OPTIONS',
		handler: handleCors,
	});

	http.route({
		pathPrefix: '/api/v1/templates/',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// GET /api/v1/templates - List templates
	http.route({
		path: '/api/v1/templates',
		method: 'GET',
		handler: listTemplates,
	});

	// POST /api/v1/templates - Create a template
	http.route({
		path: '/api/v1/templates',
		method: 'POST',
		handler: createTemplate,
	});

	// GET /api/v1/templates/{id} - One template
	http.route({
		pathPrefix: '/api/v1/templates/',
		method: 'GET',
		handler: getTemplate,
	});

	// PUT /api/v1/templates/{id} - Replace a template
	http.route({
		pathPrefix: '/api/v1/templates/',
		method: 'PUT',
		handler: updateTemplate,
	});

	// POST /api/v1/templates/{id}/publish, /unpublish, /blocks and /preview-link
	http.route({
		pathPrefix: '/api/v1/templates/',
		method: 'POST',
		handler: actOnTemplate,
	});

	// DELETE /api/v1/templates/{id} - Delete a template
	http.route({
		pathPrefix: '/api/v1/templates/',
		method: 'DELETE',
		handler: deleteTemplate,
	});

	// ============ SAVED BLOCKS ============

	http.route({
		path: '/api/v1/saved-blocks',
		method: 'OPTIONS',
		handler: handleCors,
	});

	http.route({
		pathPrefix: '/api/v1/saved-blocks/',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// GET /api/v1/saved-blocks - List saved blocks
	http.route({
		path: '/api/v1/saved-blocks',
		method: 'GET',
		handler: listSavedBlocks,
	});

	// POST /api/v1/saved-blocks - Create a saved block
	http.route({
		path: '/api/v1/saved-blocks',
		method: 'POST',
		handler: createSavedBlock,
	});

	// GET /api/v1/saved-blocks/{id} - One saved block
	http.route({
		pathPrefix: '/api/v1/saved-blocks/',
		method: 'GET',
		handler: getSavedBlock,
	});

	// PUT /api/v1/saved-blocks/{id} - Replace a saved block
	http.route({
		pathPrefix: '/api/v1/saved-blocks/',
		method: 'PUT',
		handler: updateSavedBlock,
	});

	// DELETE /api/v1/saved-blocks/{id} - Delete a saved block
	http.route({
		pathPrefix: '/api/v1/saved-blocks/',
		method: 'DELETE',
		handler: deleteSavedBlock,
	});

	// ============ RENDER ============

	http.route({
		path: '/api/v1/render',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// POST /api/v1/render - Render blocks without storing them
	http.route({
		path: '/api/v1/render',
		method: 'POST',
		handler: renderEmail,
	});

	// ============ BRAND KIT ============

	http.route({
		path: '/api/v1/brand-kit',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// GET /api/v1/brand-kit - The brand kit
	http.route({
		path: '/api/v1/brand-kit',
		method: 'GET',
		handler: getBrandKit,
	});

	// PUT /api/v1/brand-kit - Change the fields the body names
	http.route({
		path: '/api/v1/brand-kit',
		method: 'PUT',
		handler: updateBrandKit,
	});

	// ============ CAMPAIGNS ============

	http.route({
		path: '/api/v1/campaigns',
		method: 'OPTIONS',
		handler: handleCors,
	});

	http.route({
		pathPrefix: '/api/v1/campaigns/',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// GET /api/v1/campaigns - List campaigns
	http.route({
		path: '/api/v1/campaigns',
		method: 'GET',
		handler: listCampaigns,
	});

	// POST /api/v1/campaigns - Create a draft campaign
	http.route({
		path: '/api/v1/campaigns',
		method: 'POST',
		handler: createCampaign,
	});

	// GET /api/v1/campaigns/{id} - One campaign
	http.route({
		pathPrefix: '/api/v1/campaigns/',
		method: 'GET',
		handler: getCampaign,
	});

	// PUT /api/v1/campaigns/{id} - Change a draft campaign
	http.route({
		pathPrefix: '/api/v1/campaigns/',
		method: 'PUT',
		handler: updateCampaign,
	});

	// DELETE /api/v1/campaigns/{id} - Delete a draft campaign
	http.route({
		pathPrefix: '/api/v1/campaigns/',
		method: 'DELETE',
		handler: deleteCampaign,
	});

	// ============ MEDIA ============

	http.route({
		path: '/api/v1/media',
		method: 'OPTIONS',
		handler: handleCors,
	});

	http.route({
		pathPrefix: '/api/v1/media/',
		method: 'OPTIONS',
		handler: handleCors,
	});

	// GET /api/v1/media - List the media library
	http.route({
		path: '/api/v1/media',
		method: 'GET',
		handler: listMedia,
	});

	// POST /api/v1/media - Upload an image
	http.route({
		path: '/api/v1/media',
		method: 'POST',
		handler: uploadMedia,
	});

	// DELETE /api/v1/media/{id} - Delete a file
	http.route({
		pathPrefix: '/api/v1/media/',
		method: 'DELETE',
		handler: deleteMedia,
	});
}
