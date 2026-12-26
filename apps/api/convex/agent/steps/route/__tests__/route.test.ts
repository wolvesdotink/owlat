/**
 * Pure-function tests for `routeStep.route` — covers the 2 branches.
 */

import { describe, it, expect } from 'vitest';
import { getFunctionName } from 'convex/server';
import { routeStep, type RouteOutput } from '../index';
import type { Id } from '../../../../_generated/dataModel';

const messageId = 'msg_test' as Id<'inboundMessages'>;
const runCtx = { inboundMessageId: messageId, agentConfig: null };

const sampleInput = {
	inboundMessageId: messageId,
	confidence: 0.95,
	category: 'support',
};

function makeOutput(over: Partial<RouteOutput> = {}): RouteOutput {
	return {
		decision: over.decision ?? 'human_review',
		reason: over.reason ?? '',
		confidence: over.confidence ?? 0.95,
		category: over.category ?? 'support',
	};
}

describe('routeStep.route', () => {
	it('transitions to approved with source=auto when decision is auto_approve', () => {
		const route = routeStep.route(makeOutput({ decision: 'auto_approve' }), sampleInput, runCtx);
		expect(route.kind).toBe('transition');
		if (route.kind !== 'transition') return;
		expect(route.transition.to).toBe('approved');
		if (route.transition.to !== 'approved') return;
		expect(route.transition.source).toBe('auto');
	});
});

// ─── Ordered final auto-send gates ──────────────────────────────────────────
//
// Even when the autonomy tiers permit auto-approval, the final gate must fail
// closed (→ human review) when the inbound guard couldn't run or the outbound
// draft itself trips an injection pattern. fakeCtx dispatches on the shared
// `internal.*` references (identical object in test + module).

interface FakeMessage {
	from?: string;
	draftResponse?: string;
	securityFlags?: { guardUnavailable?: boolean };
}

function makeExecuteCtx(message: FakeMessage, mutationNames: string[] = []) {
	// Default to a resolvable authenticated inbound sender so the recipient-lock
	// gate passes unless a test deliberately omits/garbles `from`.
	const withFrom: FakeMessage = { from: 'Alice Customer <alice@customer.example>', ...message };
	return {
		runQuery: async (ref: unknown) => {
			const name = getFunctionName(ref as Parameters<typeof getFunctionName>[0]);
			if (name.includes('getCircuitBreakersInternal')) return [];
			if (name.includes('checkPermissionInternal'))
				return { mode: 'enabled', allowed: true, reason: 'rule permits' };
			if (name.includes('getMessage')) return withFrom;
			if (name.includes('getAgentConfig')) return null;
			if (name.includes('getBudgetStatus')) return { autonomousAutoSendAllowed: true };
			if (name.includes('interpretationHold')) return { reason: null };
			if (name.includes('itemCoverageCheck'))
				return { objections: [], reason: null, isEnforced: false };
			if (name.includes('appliedVerdictInputs'))
				return { applied: [], isTruncated: false, isItemCoverageEnforced: false, current: null };
			if (name.includes('getShadowMode')) return { enabled: false };
			throw new Error(`unexpected runQuery: ${name}`);
		},
		runMutation: async (ref: unknown) => {
			const name = getFunctionName(ref as Parameters<typeof getFunctionName>[0]);
			mutationNames.push(name);
			if (name.includes('incrementDailyCount')) return { allowed: true };
			throw new Error(`unexpected runMutation: ${name}`);
		},
	} as unknown as Parameters<typeof routeStep.execute>[0];
}

describe('routeStep.execute — auto-send safety gate', () => {
	it('downgrades to human review when the inbound guard was unavailable', async () => {
		const mutationNames: string[] = [];
		const ctx = makeExecuteCtx(
			{
				draftResponse: 'Thanks for reaching out!',
				securityFlags: { guardUnavailable: true },
			},
			mutationNames
		);
		const { output } = await routeStep.execute(ctx, sampleInput);
		expect(output.decision).toBe('human_review');
		expect(output.reason).toMatch(/guard was unavailable/i);
		expect(mutationNames.some((name) => name.includes('incrementDailyCount'))).toBe(false);
	});

	it('downgrades to human review when the inbound sender is unresolvable (recipient lock)', async () => {
		const ctx = makeExecuteCtx({
			from: '',
			draftResponse: 'Thanks for reaching out — happy to help.',
			securityFlags: {},
		});
		const { output } = await routeStep.execute(ctx, sampleInput);
		expect(output.decision).toBe('human_review');
		expect(output.reason).toMatch(/authenticated recipient/i);
	});
});
