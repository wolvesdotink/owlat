/**
 * Runs one admin operation for an API key: checks the scopes and arguments,
 * resolves the person the key acts as, calls the app's own function as them
 * and takes the secrets out of the answer.
 *
 * The function is called over HTTP, through this deployment's own address,
 * because a function called from an HTTP action would carry the identity of
 * this request, which has none.
 */

import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { extractOperationError } from '@owlat/shared/operationError';
import { internal } from '../_generated/api';
import type { ActionCtx } from '../_generated/server';
import type { AuthenticatedContext } from '../auth/apiHandlers';
import { getRequired } from '../lib/env';
import { logError } from '../lib/runtimeLog';
import { checkArguments } from './arguments';
import { mintCallerToken } from './callerToken';
import { neededScopes, type AdminOperation } from './operations';
import { redact } from './redact';
import { callWebOperation } from './webClient';

/** Characters of an answer. More would fill an agent's context with one call. */
export const MAX_ANSWER_LENGTH = 200_000;

export type OperationOutcome = { ok: true; result: unknown } | { ok: false; message: string };

async function callFunction(
	target: Extract<AdminOperation['target'], { type: 'function' }>,
	args: Record<string, unknown>,
	token: string
): Promise<unknown> {
	const client = new ConvexHttpClient(getRequired('CONVEX_CLOUD_URL'), { logger: false });
	client.setAuth(token);
	switch (target.kind) {
		case 'query':
			return await client.query(makeFunctionReference<'query'>(target.path), args);
		case 'mutation':
			return await client.mutation(makeFunctionReference<'mutation'>(target.path), args);
		case 'action':
			return await client.action(makeFunctionReference<'action'>(target.path), args);
	}
}

const shownText = (operation: AdminOperation, text: string) =>
	String(redact(text, { hidesUrls: operation.hidesUrls }));

function failure(operation: AdminOperation, error: unknown): string {
	const known = extractOperationError(error);
	if (known) return shownText(operation, `${known.category}: ${known.message}`);
	// The text of an unexpected error is for the server log, not for a key holder.
	logError('[agent access] operation failed', { operation: operation.name, error: String(error) });
	return operation.access === 'write'
		? 'The operation failed unexpectedly. Read the current state before you try again: part of it can have happened.'
		: 'The operation failed unexpectedly. Try again later.';
}

export async function runAdminOperation(
	ctx: ActionCtx,
	auth: Pick<AuthenticatedContext, 'keyId' | 'scopes'>,
	operation: AdminOperation,
	input: Record<string, unknown>
): Promise<OperationOutcome> {
	const missing = neededScopes(operation, input).filter((scope) => !auth.scopes.includes(scope));
	if (missing.length > 0) {
		return { ok: false, message: `This API key lacks the scope ${missing.join(' and ')}.` };
	}
	const checked = checkArguments(operation.args, input);
	if (!checked.ok) return checked;
	const refusal = operation.refuse?.(checked.args);
	if (refusal) return { ok: false, message: refusal };

	const caller =
		operation.access === 'read'
			? await ctx.runQuery(internal.agentAccess.principal.authorizeRead, { keyId: auth.keyId })
			: await ctx.runMutation(internal.agentAccess.principal.authorizeWrite, {
					keyId: auth.keyId,
					operation: operation.name,
					argumentNames: Object.keys(checked.args),
				});
	if (!caller.ok) return caller;

	let answer: unknown;
	try {
		const token = await mintCallerToken(ctx, caller);
		if (operation.target.type === 'web') {
			const outcome = await callWebOperation(operation.target.path, checked.args, token);
			if (!outcome.ok) return { ok: false, message: shownText(operation, outcome.message) };
			answer = outcome.result;
		} else {
			answer = await callFunction(operation.target, checked.args, token);
		}
	} catch (error) {
		return { ok: false, message: failure(operation, error) };
	}

	const result = redact(answer ?? null, { hidesUrls: operation.hidesUrls });
	if (JSON.stringify(result).length <= MAX_ANSWER_LENGTH) return { ok: true, result };
	return operation.access === 'write'
		? { ok: true, result: 'Done. The answer is too long to show.' }
		: {
				ok: false,
				message: 'The answer is too long. Ask for less, with a filter or a smaller page.',
			};
}
