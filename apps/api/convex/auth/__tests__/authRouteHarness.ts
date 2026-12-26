import { hashPassword } from 'better-auth/crypto';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { newBetterAuthHarness } from '../../__tests__/testModules';
import { components } from '../../_generated/api';
import type { ActionCtx } from '../../_generated/server';
import { createAuth } from '../auth';
import { withVerifiedClientIp } from '../ipAddress';

export type SentEmail = {
	to: string;
	subject: string;
	idempotencyKey?: string;
	expiresAt?: number;
};

/**
 * The auth instance the `/api/auth/*` route serves, behind the same proxy check
 * (`withVerifiedClientIp`), over the real BetterAuth and rate-limiter
 * components. Each request builds a fresh instance, as the route does, and every
 * `runMutation` commits on its own, as in an action.
 * Auth mail lands in `sent`.
 */
export function authRouteHarness(sent: SentEmail[] = []) {
	const t = newBetterAuthHarness();
	rateLimiterTest.register(t);
	const forward = t as unknown as {
		query: (ref: unknown, args: unknown) => Promise<unknown>;
		mutation: (ref: unknown, args: unknown) => Promise<unknown>;
	};
	const ctx = {
		runQuery: (ref: unknown, args: unknown) => forward.query(ref, args),
		runMutation: (ref: unknown, args: unknown) => forward.mutation(ref, args),
		runAction: async (_ref: unknown, params: SentEmail) => {
			sent.push(params);
		},
	} as unknown as ActionCtx;

	async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
		const response = await withVerifiedClientIp(createAuth(ctx)).handler(
			new Request(`https://owlat.example/api/auth${path}`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin: 'https://owlat.example',
					...headers,
				},
				body: JSON.stringify(body),
			})
		);
		return {
			status: response.status,
			body: await response.text(),
			retryAfter: response.headers.get('x-retry-after'),
			cookie: response.headers
				.getSetCookie()
				.map((value) => value.split(';')[0])
				.join('; '),
		};
	}

	/** An unconfirmed account, written directly: sign-up needs an invitation. */
	async function createAccount(email: string, password?: string): Promise<string> {
		const dates = { createdAt: Date.now(), updatedAt: Date.now() };
		const create = async (model: string, data: Record<string, unknown>) =>
			(await t.mutation(components.betterAuth.adapter.create, {
				input: { model, data: { ...data, ...dates } },
			} as never)) as { _id: string };
		const { _id: userId } = await create('user', { email, name: 'Ada', emailVerified: false });
		if (password !== undefined) {
			await create('account', {
				userId,
				accountId: userId,
				providerId: 'credential',
				password: await hashPassword(password),
			});
		}
		return userId;
	}

	return { t, ctx, post, createAccount };
}
