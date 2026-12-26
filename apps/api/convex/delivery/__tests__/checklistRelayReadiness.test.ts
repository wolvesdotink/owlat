/**
 * THE DEPLOYMENT-RELAY CHECKLIST ITEM ASKS A CAPABILITY (the seams plan's P0.4).
 *
 * `deployment.relay` used to require `relayProviderType === 'ses'` and an
 * enabled `'ses'` entry on the route. That was true of the gate above it at the
 * time — `setRoute` refused every other relay — and became false the moment P0.2
 * turned fallback eligibility into a catalog question. From then on a deployment
 * relaying through Mandrill (or a bring-your-own SMTP relay) had a fallback
 * configured, identities provisioned, and a readiness item that reported "No
 * verified relay fallback is configured" forever, with nothing on the screen
 * explaining why.
 *
 * Differential in both directions: the SES cases pin that the shipped verdict is
 * byte-identical, and the non-SES cases are unsatisfiable by an `=== 'ses'`
 * gate. The fail-closed cases matter as much — `relayProviderType` is a
 * free-form string on the route row, so the predicate has to refuse our own MTA
 * (the arm a fallback moves traffic AWAY from), any kind this deployment cannot
 * actually send through, and any route shape `setRoute` would refuse to save.
 *
 * The ROUTE half is kind-agnostic. The PROOF half credits each row only to the
 * kind the row names — a relay with no rows of its own reports the proof
 * missing, never another provider's proof as its own.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('../checklistProviderDetection', () => ({
	detectIpProvider: vi.fn(async () => null),
}));

import { observeDeploymentCheck } from '../checklistDeploymentValidators';
import type { ChecklistVerificationContext } from '../checklistValidatorTypes';

const NOW = Date.now();

function route(
	relayProviderType: string,
	enabledKinds: readonly string[],
	isEnabled = true
): ChecklistVerificationContext['routes'][number] {
	return {
		_id: 'route-1' as ChecklistVerificationContext['routes'][number]['_id'],
		_creationTime: NOW,
		messageType: 'transactional',
		strategy: 'single',
		providers: enabledKinds.map((providerType) => ({ providerType, isEnabled: true })),
		deliverabilityFallback: { isEnabled, relayProviderType, isWarmupOverflowEnabled: false },
		createdAt: NOW,
		updatedAt: NOW,
	} as ChecklistVerificationContext['routes'][number];
}

/** The kind the context loader tags the frozen SES sibling rows with. */
const PROOF_KIND = 'ses';

/**
 * One fresh, fully proven relay identity, in the frozen SES sibling shape the
 * verification context carries, tagged with the kind it proves. The cases below
 * hold it constant and vary the ROUTE, so a verdict that changes with the
 * configured relay changed because of the route and not because of the proof.
 */
function provenIdentity(
	providerKind: ChecklistVerificationContext['relayIdentities'][number]['providerKind'] = PROOF_KIND
): ChecklistVerificationContext['relayIdentities'][number] {
	return {
		providerKind,
		_id: 'identity-1',
		_creationTime: NOW,
		domainId: 'domain-1',
		isProviderVerified: true,
		verifiedAt: NOW - 1_000,
		spfProofState: 'not_applicable_manual_primary',
	} as unknown as ChecklistVerificationContext['relayIdentities'][number];
}

/**
 * READINESS IS PROJECTED, not re-derived. `delivery/checklist.ts` resolves
 * `isSendProviderReady` — credentials, flag AND the mutable plugin capability
 * grant — where a `ctx` exists and hands the answer to the Node-runtime
 * validator, so these cases state it directly. That the projection itself
 * matches the mutation is proved against the real query in
 * `./checklistRelayReadinessProjection.test.ts`; what is proved HERE is that
 * the item asks the projected answer rather than a private one.
 */
function context(
	routes: ChecklistVerificationContext['routes'],
	relayIdentities: ChecklistVerificationContext['relayIdentities'] = [provenIdentity()],
	readyRelayKinds: readonly string[] = [],
	verifiedDomains: ChecklistVerificationContext['verifiedDomains'] = []
): ChecklistVerificationContext {
	return {
		domain: null,
		settings: null,
		warming: null,
		routes,
		relayIdentities,
		verifiedDomains,
		tracking: [],
		postmaster: null,
		readyRelayKinds,
	};
}

const observe = async (
	ctx: ChecklistVerificationContext
): Promise<{ status: string; diagnostic: string }> => {
	const observation = await observeDeploymentCheck('deployment.relay', ctx, false);
	return { status: observation.status, diagnostic: observation.diagnostic };
};

describe('deployment.relay readiness — the shipped SES verdict is unchanged', () => {
	it('passes for a configured, enabled SES fallback with a current proof', async () => {
		expect(
			await observe(context([route('ses', ['mta', 'ses'])], [provenIdentity()], ['ses']))
		).toEqual({
			status: 'pass',
			diagnostic:
				'The deliverability fallback relay is enabled and every relay identity has a current provider and SPF proof.',
		});
	});

	it('warns when the SES route is ready but a domain proof is stale', async () => {
		const stale = {
			...provenIdentity(),
			verifiedAt: NOW - 400 * 24 * 60 * 60 * 1000,
		} as ChecklistVerificationContext['relayIdentities'][number];
		expect(await observe(context([route('ses', ['mta', 'ses'])], [stale], ['ses']))).toEqual({
			status: 'warn',
			diagnostic:
				'The deliverability fallback relay is enabled, but at least one domain proof is absent or stale.',
		});
	});

	it('warns when the fallback is switched off', async () => {
		expect(
			await observe(context([route('ses', ['mta', 'ses'], false)], [provenIdentity()], ['ses']))
		).toEqual({
			status: 'warn',
			diagnostic: 'No verified relay fallback is configured.',
		});
	});
});

describe('deployment.relay readiness — every eligible relay counts, not just SES', () => {
	it('does not let another kind’s leftover identity rows prove this relay', async () => {
		// A deployment that switches its fallback from SES to Mandrill KEEPS its SES
		// sibling rows — nothing deletes them on a switch, and `verifyDomain` goes on
		// refreshing them, so `isProviderVerified`/`verifiedAt` stay current forever.
		// Crediting them would report `pass` ("every relay identity has a current
		// provider and SPF proof") for a relay that holds ZERO identities and refuses
		// every domain the moment the breaker opens. The proof rows belong to one
		// kind; only that kind may be proven by them.
		expect(
			await observe(
				context([route('mandrill', ['mta', 'mandrill'])], [provenIdentity()], ['mandrill'])
			)
		).toEqual({
			status: 'warn',
			diagnostic:
				'The deliverability fallback relay is enabled, but at least one domain proof is absent or stale.',
		});
		// A MIXED deployment — one message type relaying through the kind these
		// rows prove, another through a kind they say nothing about — is the same
		// question asked twice, and one answer must not cover the other.
		expect(
			await observe(
				context(
					[route(PROOF_KIND, ['mta', PROOF_KIND]), route('mandrill', ['mta', 'mandrill'])],
					[provenIdentity()],
					[PROOF_KIND, 'mandrill']
				)
			)
		).toEqual({
			status: 'warn',
			diagnostic:
				'The deliverability fallback relay is enabled, but at least one domain proof is absent or stale.',
		});
		// Same rows, same everything — only the configured relay differs.
		expect(
			await observe(
				context([route(PROOF_KIND, ['mta', PROOF_KIND])], [provenIdentity()], [PROOF_KIND])
			)
		).toEqual({
			status: 'pass',
			diagnostic:
				'The deliverability fallback relay is enabled and every relay identity has a current provider and SPF proof.',
		});
	});

	it('names no provider in any of its three verdicts, nor in the action it hands the operator', async () => {
		// The copy is what an operator reads, and it used to say "The SES fallback
		// route" under a gate that no longer means SES — as did the remediation line
		// rendered beside it (`DELIVERABILITY_NEXT_ACTIONS`, via
		// `delivery/checklist.ts` and `checklistGuidance.ts`), which is the half that
		// tells a Mandrill deployment what to do next. Both are pinned here so they
		// cannot separate again, and against the CATALOG's own vocabulary rather than
		// a hand-written list, so a sixth kind cannot be smuggled into either.
		const { DELIVERABILITY_NEXT_ACTIONS } = await import('@owlat/shared');
		const copy = [
			(await observe(context([route('ses', ['mta', 'ses'])], [provenIdentity()], ['ses'])))
				.diagnostic,
			(await observe(context([route('ses', ['mta', 'ses'])], [], ['ses']))).diagnostic,
			(await observe(context([]))).diagnostic,
			DELIVERABILITY_NEXT_ACTIONS['deployment.relay'],
		];
		const { SEND_PROVIDER_CATALOG } = await import('../../lib/sendProviders/catalog');
		for (const line of copy) {
			for (const entry of SEND_PROVIDER_CATALOG) {
				expect(line.toLowerCase()).not.toContain(entry.kind.toLowerCase());
				expect(line.toLowerCase()).not.toContain(entry.label.toLowerCase());
			}
		}
	});
});

describe('deployment.relay readiness — fail closed on what it cannot vouch for', () => {
	it('refuses a fallback that names our own MTA', async () => {
		// The one sanctioned identity check (own MTA or not), read through `isFallbackRelayEligible`: the
		// MTA is the arm a fallback moves traffic away from. A route row naming it
		// would otherwise match an enabled `mta` entry — which every deployment has
		// — and report a relay that does not exist as ready. Handed a projection
		// that says the own MTA IS ready, so the refusal is the eligibility rule
		// and not a missing credential.
		expect(await observe(context([route('mta', ['mta'])], [provenIdentity()], ['mta']))).toEqual({
			status: 'warn',
			diagnostic: 'No verified relay fallback is configured.',
		});
	});

	it('refuses a relay kind this deployment cannot actually send through', async () => {
		// The projection does not name it: credentials absent, flag off, or — the
		// case env presence alone cannot see — a bundled plugin transport whose
		// `send:transport` grant has been revoked. A relay this deployment cannot
		// send through is not a fallback, it is a second outage, and that is the
		// same reading `setRoute` and `resolveRoute` gate on.
		expect(await observe(context([route('mandrill', ['mta', 'mandrill'])]))).toEqual({
			status: 'warn',
			diagnostic: 'No verified relay fallback is configured.',
		});
	});

	it('refuses a relay kind no longer in the catalog', async () => {
		// Fails closed even against a projection that vouches for it: a retired kind
		// has no catalog entry, so nothing downstream could dispatch through it.
		expect(
			await observe(
				context([route('postmark', ['mta', 'postmark'])], [provenIdentity()], ['postmark'])
			)
		).toEqual({
			status: 'warn',
			diagnostic: 'No verified relay fallback is configured.',
		});
	});

	it('refuses an eligible relay that is not an enabled entry on the route', async () => {
		// The relay must ALSO be a live provider on the route it is the fallback
		// for — `routeCarriesEnabledRelay`, the same function `setRoute` throws on
		// at save time rather than a second copy of the rule. Read against whichever
		// kind the fallback named, so it is the same rule for every kind.
		expect(await observe(context([route('ses', ['mta'])], [provenIdentity()], ['ses']))).toEqual({
			status: 'warn',
			diagnostic: 'No verified relay fallback is configured.',
		});
	});

	it('does NOT re-judge the own-arm precondition setRoute already enforces', async () => {
		// The third condition `setRoute` throws on (`routeCarriesOwnArm`) is
		// deliberately NOT asked here. The mutation refuses to SAVE a fallback on a
		// route with no enabled own arm, so the only rows this could ever reject are
		// ones persisted before that gate existed — and the operator would then be
		// told "No verified relay fallback is configured" about a relay that works,
		// for a configuration they did not change and cannot fix from this item.
		//
		// Re-using the save-time RULES is the point of asking the same module; re-
		// litigating a save-time SHAPE the operator cannot act on is not.
		expect(await observe(context([route('ses', ['ses'])], [provenIdentity()], ['ses']))).toEqual({
			status: 'pass',
			diagnostic:
				'The deliverability fallback relay is enabled and every relay identity has a current provider and SPF proof.',
		});
	});
});

describe('deployment.relay readiness — the rows say whose proof they are', () => {
	it('credits a proof to the kind its row names', async () => {
		// The same row, tagged with another kind, proves that kind's relay and
		// stops proving the one it used to.
		expect(
			await observe(
				context(
					[route('mandrill', ['mta', 'mandrill'])],
					[provenIdentity('mandrill')],
					['mandrill']
				)
			)
		).toMatchObject({ status: 'pass' });
		expect(
			await observe(
				context(
					[route(PROOF_KIND, ['mta', PROOF_KIND])],
					[provenIdentity('mandrill')],
					[PROOF_KIND]
				)
			)
		).toMatchObject({ status: 'warn' });
	});

	it('names the rows’ kinds in the evidence, and none when there are no rows', async () => {
		const evidence = async (relayIdentities: ChecklistVerificationContext['relayIdentities']) =>
			(
				await observeDeploymentCheck(
					'deployment.relay',
					context([route('mandrill', ['mta', 'mandrill'])], relayIdentities, ['mandrill']),
					false
				)
			).observedValues.slice(0, 2);
		expect(await evidence([provenIdentity()])).toEqual([
			`proof-kind=${PROOF_KIND}`,
			'configured-relay=mandrill',
		]);
		expect(await evidence([])).toEqual(['proof-kind=none', 'configured-relay=mandrill']);
	});
});

describe('deployment.relay readiness — a relay that cannot be asked', () => {
	const domain = (domainId: string, ...confirmedRelayKinds: string[]) => ({
		domainId,
		confirmedRelayKinds,
	});
	const observeResend = (
		verifiedDomains: ChecklistVerificationContext['verifiedDomains'],
		identities: ChecklistVerificationContext['relayIdentities'] = []
	) =>
		observeDeploymentCheck(
			'deployment.relay',
			context([route('resend', ['mta', 'resend'])], identities, ['resend'], verifiedDomains),
			false
		);

	it('passes once an admin confirmed every verified domain, and says it is no proof', async () => {
		const observation = await observeResend([domain('d1', 'resend'), domain('d2', 'resend')]);
		expect(observation).toMatchObject({
			status: 'pass',
			diagnostic:
				'The fallback provider is enabled, and an admin confirmed every verified domain for it.',
		});
		expect(observation.observedValues).toEqual([
			'proof-kind=none',
			'configured-relay=resend',
			'domain-id=d1',
			'proof=confirmed:resend',
			'domain-id=d2',
			'proof=confirmed:resend',
		]);
	});

	it('ignores the leftover proof rows of a former fallback', async () => {
		const stale = { ...provenIdentity(), isProviderVerified: false } as never;
		expect(await observeResend([domain('d1', 'resend')], [stale])).toMatchObject({
			status: 'pass',
		});
	});

	it('warns while a domain is not confirmed, or there is none', async () => {
		for (const domains of [[], [domain('d1')], [domain('d1', 'resend'), domain('d2', 'smtp')]]) {
			expect(await observeResend(domains)).toMatchObject({
				status: 'warn',
				diagnostic: expect.stringContaining('not confirmed'),
			});
		}
	});
});
