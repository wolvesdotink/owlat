/**
 * What the content routes share at the HTTP edge: transactional emails,
 * marketing templates and saved blocks read their body, their headers and
 * their path, and answer a spent write budget, the same way.
 */

import type { ApiErrorReason, ContentIssue, TransactionalEmailInput } from '@owlat/public-contract';
import { decodeRequest, editBlocksRequestSchema } from '@owlat/public-contract/schemas';
import type { EmailTheme } from '@owlat/shared';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import type { AuthenticatedContext } from '../auth/apiHandlers';
import {
	errorResponse,
	invalidInputResponse,
	jsonResponse,
	pathSegmentAfter,
	type RateLimitHeaders,
} from '../auth/apiResponses';
import { isValidConvexId } from '../lib/inputGuards';
import { checkContent, contentRefusal, sizeRefusal, type ContentRefusal } from './templateContent';

/**
 * Body ceiling of a template write. Block content is larger than any other
 * request body, but a stored email has to fit one Convex document together
 * with its rendered HTML, so the content check refuses most of a body this
 * size before the write does.
 */
export const MAX_TEMPLATE_BODY_BYTES = 1_000_000;

/** May the key put content live, or change content that is? */
export const mayPublish = (auth: AuthenticatedContext) => auth.scopes.includes('templates:publish');

export async function readJson(request: Request): Promise<unknown | Response> {
	try {
		return await request.json();
	} catch {
		return errorResponse('invalid_input', 'Invalid JSON in request body');
	}
}

/** Whether the path goes on after `/{marker}/{name}` with exactly `trailing`. */
export function hasTrailing(
	request: Request,
	marker: string,
	trailing: readonly string[]
): boolean {
	const parts = new URL(request.url).pathname.split('/');
	const rest = parts.slice(parts.indexOf(marker) + 2).filter(Boolean);
	return rest.length === trailing.length && rest.every((part, i) => part === trailing[i]);
}

/** The Convex id after `marker` in the path, or the 400 / 404 to answer. */
export function idFromPath(
	request: Request,
	marker: string,
	noun: string,
	trailing: readonly string[] = []
): string | Response {
	const segment = pathSegmentAfter(request, marker);
	if (!segment.ok && segment.reason === 'missing') {
		return invalidInputResponse(`The ${noun} ID is required`, 'id');
	}
	if (!hasTrailing(request, marker, trailing)) return errorResponse('not_found', 'Not found');
	if (!segment.ok || !isValidConvexId(segment.value)) {
		return invalidInputResponse(`Invalid ${noun} ID format`, 'id');
	}
	return segment.value;
}

/** The last segment of the path when it is one of `actions`, else `null`. */
export function actionFromPath<Action extends string>(
	request: Request,
	actions: readonly Action[]
): Action | null {
	const segments = new URL(request.url).pathname.split('/').filter(Boolean);
	const last = segments[segments.length - 1];
	return actions.find((action) => action === last) ?? null;
}

/** The revision an `If-Match` header names, `undefined` without one, or the 400. */
export function ifMatchRevision(request: Request): number | undefined | Response {
	const header = request.headers.get('If-Match');
	if (header === null || header.trim() === '') return undefined;
	const match = /^\s*(?:W\/)?"?(\d{1,15})"?\s*$/.exec(header);
	if (!match) {
		return invalidInputResponse(
			'If-Match must be the revision a read answered with, such as "3"',
			'If-Match'
		);
	}
	return Number(match[1]);
}

export const etag = (item: { revision: number }) => ({ ETag: `"${item.revision}"` });

/** The `whilePublished` query parameter, or the 400. */
export function whilePublishedParam(request: Request): boolean | Response {
	const value = new URL(request.url).searchParams.get('whilePublished');
	if (value !== null && value !== 'true' && value !== 'false') {
		return invalidInputResponse('whilePublished must be true or false', 'whilePublished');
	}
	return value === 'true';
}

export function rateLimitedResponse(
	retryAfterSeconds: number,
	rateLimit: RateLimitHeaders
): Response {
	return errorResponse(
		'rate_limited',
		'Too many content writes from this API key. Retry after the Retry-After header.',
		{
			data: { reason: 'template_write_rate_limited' satisfies ApiErrorReason },
			retryAfter: retryAfterSeconds,
			rateLimit,
		}
	);
}

export const refusalResponse = (refusal: ContentRefusal) =>
	errorResponse('invalid_input', refusal.message, { data: refusal.data });

/** The instance's email theme, which `prepareContent` and `checkContent` render with. */
export async function loadThemeInAction(ctx: ActionCtx): Promise<EmailTheme | undefined> {
	return (await ctx.runQuery(internal.emailBlocks.renderingPool.getEmailTheme, {})) ?? undefined;
}

/** The content of a decoded body, checked and serialised as the row stores it. */
export type PreparedContent =
	| {
			ok: true;
			defaultLanguage: string;
			/** The sanitised blocks the content check returned, as stored JSON. */
			content: string;
			/** The translation overlays as stored JSON. */
			translations: string;
			issues: ContentIssue[];
	  }
	| { ok: false; response: Response };

type ContentBody = Pick<TransactionalEmailInput, 'blocks' | 'defaultLanguage' | 'isLightOnly'> & {
	previewText?: string | null;
	translations?: Record<
		string,
		{ subject?: string | null; previewText?: string | null; blocks?: Record<string, unknown> }
	>;
};

/**
 * Check the blocks and translations of a body the way the editor would before
 * saving them, and serialise them as the row stores them. Refuses a block the
 * content check finds an error in, naming the block, and content too large to
 * store. A write and the render (`renderHttp.ts`) both start here. `theme` is
 * the instance's email theme, which the stored HTML is rendered with.
 */
export function prepareContent(
	body: ContentBody,
	variableType: 'data' | 'personalization',
	theme: EmailTheme | undefined
): PreparedContent {
	const defaultLanguage = body.defaultLanguage ?? 'en';
	const translations = body.translations ?? {};
	if (Object.prototype.hasOwnProperty.call(translations, defaultLanguage)) {
		return {
			ok: false,
			response: invalidInputResponse(
				'A translation cannot be in the default language; the default-language content is subject and blocks',
				`translations.${defaultLanguage}`
			),
		};
	}

	const check = checkContent(
		body.blocks,
		{
			variableType,
			language: defaultLanguage,
			previewText: body.previewText ?? undefined,
			isLightOnly: body.isLightOnly ?? undefined,
		},
		theme
	);
	const stored: Record<string, Record<string, unknown>> = {};
	for (const [language, overlay] of Object.entries(translations)) {
		stored[language] = {
			...(typeof overlay.subject === 'string' ? { subject: overlay.subject } : {}),
			...(variableType === 'personalization' && typeof overlay.previewText === 'string'
				? { previewText: overlay.previewText }
				: {}),
			blocks: overlay.blocks ?? {},
		};
	}
	const translationsJson = JSON.stringify(stored);
	const languageCount = 1 + Object.keys(stored).length;
	const refusal = contentRefusal(check) ?? sizeRefusal(check, translationsJson, languageCount);
	if (refusal) return { ok: false, response: refusalResponse(refusal) };

	return {
		ok: true,
		defaultLanguage,
		content: JSON.stringify(check.blocks),
		translations: translationsJson,
		issues: check.issues,
	};
}

/** What a block edit passes to its mutation, or the 400 to answer. */
export async function readBlockEdit(
	request: Request,
	auth: AuthenticatedContext
): Promise<
	| {
			ok: true;
			args: {
				keyId: AuthenticatedContext['keyId'];
				operationsJson: string;
				expectedRevision?: number;
				whilePublished: boolean;
				canPublish: boolean;
			};
	  }
	| { ok: false; response: Response }
> {
	const refuse = (response: Response) => ({ ok: false as const, response });
	const expectedRevision = ifMatchRevision(request);
	if (expectedRevision instanceof Response) return refuse(expectedRevision);
	const whilePublished = whilePublishedParam(request);
	if (whilePublished instanceof Response) return refuse(whilePublished);
	const raw = await readJson(request);
	if (raw instanceof Response) return refuse(raw);
	const decoded = decodeRequest(editBlocksRequestSchema, raw);
	if (!decoded.ok) return refuse(invalidInputResponse(decoded.message, decoded.field));
	return {
		ok: true,
		args: {
			keyId: auth.keyId,
			operationsJson: JSON.stringify(decoded.value.operations),
			...(expectedRevision === undefined ? {} : { expectedRevision }),
			whilePublished,
			canPublish: mayPublish(auth),
		},
	};
}

/** The answer to a delete. */
export const deletedResponse = (id: string) => jsonResponse({ data: { id, deleted: true } });
