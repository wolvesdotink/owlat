import { hashPassword } from 'better-auth/crypto';
import { getFunctionName, type FunctionReference } from 'convex/server';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { newBetterAuthHarness } from '../../__tests__/testModules';
import { components } from '../../_generated/api';
import type { ActionCtx } from '../../_generated/server';
import { sendAnonymousMail, type AnonymousMailRequest } from '../anonymousMailSend';
import { createAuth } from '../auth';
import { withVerifiedClientIp } from '../ipAddress';

export type SentEmail = {
	to: string;
	subject: string;
	idempotencyKey?: string;
	expiresAt?: number;
};

/** A name for a function of the app or of a component. */
function nameOf(ref: unknown): string {
	const inComponent = (ref as Record<symbol, string | undefined>)[Symbol.for('toReferencePath')];
	return inComponent ?? getFunctionName(ref as FunctionReference<'query'>);
}

/**
 * The auth instance the `/api/auth/*` route serves, behind the same proxy check
 * (`withVerifiedClientIp`), over the real BetterAuth and rate-limiter
 * components. Each request builds a fresh instance, as the route does, and every
 * `runMutation` commits on its own, as in an action.
 * Auth mail lands in `sent`. Scheduled functions run once the response is there.
 */
export function authRouteHarness(sent: SentEmail[] = []) {
	const t = newBetterAuthHarness();
	rateLimiterTest.register(t);
	const forward = t as unknown as {
		query: (ref: unknown, args: unknown) => Promise<unknown>;
		mutation: (ref: unknown, args: unknown) => Promise<unknown>;
	};
	let calls: string[] = [];
	/** The backend functions the last response waited for. */
	const waitedFor: string[] = [];
	/** Set `refusal` to make the transport give up on every mail. */
	const transport: { refusal?: Error } = {};
	/** What the scheduled functions threw: Convex shows it to the operator. */
	const failures: unknown[] = [];
	const deliver = async (mail: SentEmail) => {
		if (transport.refusal) throw transport.refusal;
		sent.push(mail);
	};
	const scheduled: Array<() => Promise<unknown>> = [];
	const ctx: ActionCtx = {
		runQuery: (ref: unknown, args: unknown) => {
			calls.push(nameOf(ref));
			return forward.query(ref, args);
		},
		runMutation: (ref: unknown, args: unknown) => {
			calls.push(nameOf(ref));
			return forward.mutation(ref, args);
		},
		runAction: async (ref: unknown, params: SentEmail) => {
			calls.push(nameOf(ref));
			await deliver(params);
		},
		scheduler: {
			runAfter: async (_delayMs: number, ref: unknown, args: unknown) => {
				const name = nameOf(ref);
				calls.push(`schedule ${name}`);
				scheduled.push(() =>
					name === 'auth/anonymousMailSend:send'
						? sendAnonymousMail(ctx, args as AnonymousMailRequest)
						: deliver(args as SentEmail)
				);
			},
		},
	} as unknown as ActionCtx;

	async function runScheduled() {
		for (const run of scheduled.splice(0)) await run().catch((error) => failures.push(error));
	}

	async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
		calls = [];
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
		waitedFor.splice(0, Infinity, ...calls);
		await runScheduled();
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

	return { t, ctx, post, runScheduled, createAccount, waitedFor, transport, failures };
}
