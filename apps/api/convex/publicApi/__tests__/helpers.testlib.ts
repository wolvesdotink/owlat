/** What the public API's integration tests share: the harness, keys and requests. */

import { convexTest } from 'convex-test';
import { expect } from 'vitest';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import {
	apiErrorResponseSchema,
	publicOperation,
	reasonsAt,
	successBodySchema,
	type PublicOperationId,
} from '@owlat/public-contract/schemas';
import schema from '../../schema';
import type { Id } from '../../_generated/dataModel';
import { modules as allModules } from '../../__tests__/testModules';
import { hashApiKey } from '../../auth/apiKeyAuth';

const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			![
				'emailBlocks/rendering.ts',
				'sesActions',
				'agent/',
				'knowledgeExtraction',
				'files/processing',
				'visualizationAgent',
				'llmProvider',
			].some((part) => path.includes(part))
	)
);

export function setupTest() {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	return t;
}
export type T = ReturnType<typeof setupTest>;

let keyCounter = 0;

/** Store a key made today: what it leaves out of `scopes` is left out on purpose. */
export async function seedKey(
	t: T,
	scopes: string[],
	options: { isOlderKey?: boolean } = {}
): Promise<{ key: string; keyId: Id<'apiKeys'> }> {
	keyCounter += 1;
	const key = `lm_live_${String(keyCounter).padStart(4, '0')}${'k'.repeat(40)}`;
	const keyHash = await hashApiKey(key);
	const keyId = await t.run(async (ctx) =>
		ctx.db.insert('apiKeys', {
			name: 'agent-key',
			keyHash,
			keyPrefix: 'lm_live_',
			isActive: true,
			scopes,
			...(options.isOlderKey ? {} : { hasPublishScopeChoice: true }),
			createdAt: Date.now(),
			updatedAt: Date.now(),
		})
	);
	return { key, keyId };
}

export function request(
	t: T,
	key: string,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {}
) {
	return t.fetch(path, {
		method,
		headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

/** The body of an answer that is the operation's documented success. */
export async function success(operationId: PublicOperationId, res: Response): Promise<any> {
	const operation = publicOperation(operationId);
	const body = await res.json();
	expect(res.status, JSON.stringify(body)).toBe(operation.success.status);
	expect(successBodySchema(operation).safeParse(body).error?.issues).toBeUndefined();
	return body.data;
}

/** The error of an answer that is a refusal the operation documents. */
export async function refusal(
	operationId: PublicOperationId,
	res: Response,
	status: number,
	reason: string
): Promise<{ message: string; data: Record<string, unknown> }> {
	const body = await res.json();
	expect(res.status, JSON.stringify(body)).toBe(status);
	expect(apiErrorResponseSchema.safeParse(body).error?.issues).toBeUndefined();
	expect(body.error.data?.reason).toBe(reason);
	expect(reasonsAt(publicOperation(operationId), status)).toContain(reason);
	return body.error;
}

/** A text block as the editor stores it: the renderer validates every field. */
export const text = (id: string, html: string) => ({
	id,
	type: 'text',
	content: { html, blockType: 'paragraph', fontSize: 14, textColor: '#374151' },
});

export const image = (id: string, src: string) => ({
	id,
	type: 'image',
	content: { src, alt: 'A picture', width: 100, align: 'center' },
});
