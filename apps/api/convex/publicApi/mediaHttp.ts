/**
 * `/api/v1/media`: list, upload and delete files of the media library with an
 * API key, so an image block has a picture to show.
 *
 * An upload is JSON with the bytes in base64, not multipart: an agent can only
 * produce JSON, and the MCP tools call this same handler.
 */

import { detectDoubleExtension, detectFileType } from '@owlat/email-scanner';
import {
	MAX_MEDIA_UPLOAD_BYTES,
	type ApiErrorReason,
	type MediaUploadType,
} from '@owlat/public-contract';
import {
	decodeRequest,
	readListQuery,
	uploadMediaRequestSchema,
} from '@owlat/public-contract/schemas';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import {
	createAuthenticatedHandler,
	requireScope,
	type AuthenticatedContext,
} from '../auth/apiHandlers';
import {
	errorResponse,
	errorResponseFromThrow,
	invalidInputResponse,
	jsonResponse,
} from '../auth/apiResponses';
import { base64ToBytes } from '../lib/bytes';
import { deletedResponse, idFromPath, rateLimitedResponse, readJson } from './templateHttp';

/** Body ceiling of an upload: the largest image in base64, and its other fields. */
export const MAX_MEDIA_BODY_BYTES = Math.ceil(MAX_MEDIA_UPLOAD_BYTES / 3) * 4 + 10_000;

const EXTENSIONS: Record<MediaUploadType, readonly string[]> = {
	'image/png': ['.png'],
	'image/jpeg': ['.jpg', '.jpeg'],
	'image/gif': ['.gif'],
	'image/webp': ['.webp'],
};

const refuseImage = (message: string, field: string) =>
	errorResponse('invalid_input', message, {
		data: { reason: 'invalid_image' satisfies ApiErrorReason, field },
	});

/** The bytes of the image the body carries, or why it is refused. */
function readImage(contentType: MediaUploadType, base64: string) {
	const field = 'contentBase64';
	if (/[^A-Za-z0-9+/=\s]/.test(base64)) return refuseImage('contentBase64 is not base64', field);
	const bytes = base64ToBytes(base64);
	if (bytes.length === 0) return refuseImage('The image is empty', field);
	if (bytes.length > MAX_MEDIA_UPLOAD_BYTES) {
		return refuseImage(`The image is larger than ${MAX_MEDIA_UPLOAD_BYTES / 1_000_000} MB`, field);
	}
	if (detectFileType(bytes.subarray(0, 64))?.mime !== contentType) {
		return refuseImage(`The bytes are not an ${contentType} file`, field);
	}
	return bytes;
}

/**
 * GET /api/v1/media - List the library's files, newest first.
 */
export const listMedia = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'media:read', request.headers.get('Origin'));
		if (denied) return denied;
		const query = readListQuery(new URL(request.url).searchParams);
		if (!query.ok) return invalidInputResponse(query.message, query.field);
		if (query.value.search !== undefined) {
			return invalidInputResponse('Media cannot be searched', 'search');
		}
		try {
			return jsonResponse(
				await ctx.runQuery(internal.publicApi.media.listForApi, {
					limit: query.value.limit,
					cursor: query.value.cursor,
				})
			);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to list media');
		}
	}
);

/**
 * POST /api/v1/media - Upload an image.
 */
export const uploadMedia = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'media:write', request.headers.get('Origin'));
		if (denied) return denied;
		const raw = await readJson(request);
		if (raw instanceof Response) return raw;
		const decoded = decodeRequest(uploadMediaRequestSchema, raw);
		if (!decoded.ok) return invalidInputResponse(decoded.message, decoded.field);
		const { contentType, contentBase64, alt } = decoded.value;
		const filename = decoded.value.filename.trim();
		// eslint-disable-next-line no-control-regex -- control characters are what this refuses
		if (/[\u0000-\u001f\u007f/\\]/.test(filename) || detectDoubleExtension(filename).detected) {
			return refuseImage('filename must be a plain file name, such as hero.png', 'filename');
		}
		if (!EXTENSIONS[contentType].some((ext) => filename.toLowerCase().endsWith(ext))) {
			return refuseImage(
				`filename must end in ${EXTENSIONS[contentType].join(' or ')} for ${contentType}`,
				'filename'
			);
		}
		const bytes = readImage(contentType, contentBase64);
		if (bytes instanceof Response) return bytes;

		const storageId = await ctx.storage.store(new Blob([bytes], { type: contentType }));
		try {
			const outcome = await ctx.runMutation(internal.publicApi.media.registerForApi, {
				keyId: auth.keyId,
				storageId,
				filename,
				mimeType: contentType,
				...(alt?.trim() ? { alt: alt.trim() } : {}),
			});
			if (!outcome.ok) {
				await ctx.storage.delete(storageId);
				return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			}
			return jsonResponse({ data: outcome.asset }, 201);
		} catch (error) {
			// Nothing references the blob yet; do not leave it behind.
			await ctx.storage.delete(storageId);
			return errorResponseFromThrow(error, 'Failed to store the image');
		}
	},
	{ maxBodyBytes: MAX_MEDIA_BODY_BYTES }
);

/**
 * DELETE /api/v1/media/{id} - Delete a file nothing shows any more.
 */
export const deleteMedia = createAuthenticatedHandler(
	async (ctx: ActionCtx, request: Request, auth: AuthenticatedContext): Promise<Response> => {
		const denied = requireScope(auth, 'media:write', request.headers.get('Origin'));
		if (denied) return denied;
		const assetId = idFromPath(request, 'media', 'media');
		if (assetId instanceof Response) return assetId;
		try {
			const outcome = await ctx.runMutation(internal.publicApi.media.deleteForApi, {
				keyId: auth.keyId,
				assetId,
			});
			if (!outcome.ok) return rateLimitedResponse(outcome.retryAfterSeconds, auth.rateLimit);
			return deletedResponse(outcome.id);
		} catch (error) {
			return errorResponseFromThrow(error, 'Failed to delete the file');
		}
	}
);
