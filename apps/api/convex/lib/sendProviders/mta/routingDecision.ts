/** The backend's half of `POST /send/decision`: ask the MTA, and read its answer. */

import { ROUTING_LEASE_TOKEN_MAX_LENGTH } from '@owlat/shared/routingDispatch';
import { correlationHeader } from '@owlat/shared/correlation';
import {
	MTA_RELAY_ALLOWED_REASON,
	acceptedRelayReasonsHeader,
	isMtaRelayDecisionReason,
	mtaDeferReasonOrigin,
	type MtaDeferReason,
	type MtaOptInRelayReason,
	type MtaRoutingDecision,
	type MtaRoutingDecisionRequest,
} from '@owlat/mta-protocol/routingDecision';
import { clampRetryAfterMs, LOCAL_DEFER_MS } from '../errors';
import { transportEnvOptional } from '../transportEnv';
import type { SendTransportRecord } from '../transports';
import type { MtaExtras } from '../types';
import { mtaIpPoolFor } from './ipPool';

const MTA_DECISION_TIMEOUT_MS = 5_000;

/**
 * A decision, plus whether a `defer` means the endpoint could not be reached
 * at all: a refused connection, a timeout, or a 5xx from the MTA or the proxy
 * in front of it. That is an outage the caller waits out (a hold bounded by
 * the delivery deadline), not an answer. A 4xx, a malformed body and an
 * unconfigured endpoint stay ordinary deferrals: they do not clear by waiting,
 * so the routing attempt cap ends them.
 */
export type MtaRoutingDecisionResult =
	| Exclude<MtaRoutingDecision, { kind: 'defer' }>
	| (Extract<MtaRoutingDecision, { kind: 'defer' }> & { isUnreachable?: true });

const UNREACHABLE_DEFER: MtaRoutingDecisionResult = {
	kind: 'defer',
	retryAfterMs: LOCAL_DEFER_MS,
	origin: 'local',
	isUnreachable: true,
};

/**
 * Take a last-mile routing lease from ONE configured MTA transport.
 *
 * `transport` names WHICH one, for the same reason `sendEmail` takes it: a
 * lease is granted by the MTA that will be asked to honour it, so taking it
 * from the default instance and then presenting it to `mta#secondary` would be
 * presenting one server's decision to another. The caller passes the transport
 * it is about to send through.
 *
 * `input` IS the request body, typed against its one declaration rather
 * than restated field by field: the MTA's `validRequest` checks an EXACT key
 * list, so a field added to `MtaRoutingDecisionRequest` and honoured there while
 * this producer still emitted the old body would be answered 400 — and a 400 is
 * indistinguishable here from an unreachable endpoint, so every governed
 * own-MTA send would defer with nothing failing to compile. The one divergence
 * is `ipPool`: the wire requires it, this caller may omit it, and
 * {@link mtaIpPoolFor} fills it in from the message type.
 */
export async function resolveMtaRoutingDecision(
	transport: SendTransportRecord,
	input: Omit<MtaRoutingDecisionRequest, 'ipPool'> & { ipPool?: MtaExtras['ipPool'] },
	correlationId?: string,
	/** The opt-in relay reasons this message has a fallback for; the MTA answers no others. */
	acceptedRelayReasons: readonly MtaOptInRelayReason[] = []
): Promise<MtaRoutingDecisionResult> {
	const baseUrl = transportEnvOptional(transport, 'MTA_API_URL');
	const apiKey = transportEnvOptional(transport, 'MTA_API_KEY');
	if (!baseUrl || !apiKey) return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), MTA_DECISION_TIMEOUT_MS);
	try {
		const response = await fetch(`${baseUrl.replace(/\/$/, '')}/send/decision`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${apiKey}`,
				// Headers, never body keys: the decision intake checks an exact key list.
				...correlationHeader(correlationId, 'mta'),
				...acceptedRelayReasonsHeader(acceptedRelayReasons),
			},
			body: JSON.stringify({ ...input, ipPool: mtaIpPoolFor(input.ipPool, input.messageType) }),
			signal: controller.signal,
		});
		if (response.status >= 500) return UNREACHABLE_DEFER;
		if (!response.ok) return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
		let value: unknown;
		try {
			value = await response.json();
		} catch (error) {
			// A body that is not JSON is an answer we cannot read, not an outage. A
			// body cut off by a reset or by the timeout above is the outage.
			if (error instanceof SyntaxError) {
				return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
			}
			return UNREACHABLE_DEFER;
		}
		if (typeof value !== 'object' || value === null || Array.isArray(value)) {
			return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
		}
		const result = value as Record<string, unknown>;
		if (result['decision'] === 'mta') {
			const lease = result['lease'];
			if (
				Object.keys(result).length === 2 &&
				typeof lease === 'object' &&
				lease !== null &&
				!Array.isArray(lease) &&
				Object.keys(lease).length === 3 &&
				typeof (lease as Record<string, unknown>)['token'] === 'string' &&
				((lease as Record<string, unknown>)['token'] as string).length > 0 &&
				((lease as Record<string, unknown>)['token'] as string).length <=
					ROUTING_LEASE_TOKEN_MAX_LENGTH &&
				typeof (lease as Record<string, unknown>)['providerProbe'] === 'boolean' &&
				typeof (lease as Record<string, unknown>)['globalProbe'] === 'boolean'
			) {
				return {
					kind: 'mta',
					leaseToken: (lease as Record<string, string>)['token']!,
					isProviderProbe: (lease as Record<string, boolean>)['providerProbe']!,
					isGlobalProbe: (lease as Record<string, boolean>)['globalProbe']!,
				};
			}
		}
		// The accept-list is the package's constant, never a mirror of it: a relay
		// reason the emitter may legally send but this reader does not recognise
		// falls through to the unrecognised-answer return below and becomes a
		// 60-second defer that `delivery/deferralOutcome.ts` never counts — a
		// failover silently turned into a wait. The defer half is derived the same
		// way, one line down.
		if (
			result['decision'] === 'relay' &&
			Object.keys(result).length === 2 &&
			isMtaRelayDecisionReason(result['reason'])
		) {
			return { kind: 'relay', reason: result['reason'] };
		}
		if (
			result['decision'] === 'relay' &&
			Object.keys(result).length === 1 &&
			input.candidateProvider === 'relay'
		) {
			return { kind: 'relay', reason: MTA_RELAY_ALLOWED_REASON };
		}
		const deferOrigin = mtaDeferReasonOrigin(result['reason']);
		if (
			result['decision'] === 'defer' &&
			Object.keys(result).length === 3 &&
			Object.keys(result).every((key) => ['decision', 'reason', 'retryAfterMs'].includes(key)) &&
			deferOrigin !== undefined
		) {
			const retryAfterMs = result['retryAfterMs'];
			// AN ANSWER THE MTA ITSELF GAVE, which is not the same as an answer ABOUT
			// THIS IDENTITY: the reason decides that, and only its `governed` half is
			// the defer shape gate 2 may count. Honour the delay either way — the
			// message waits the same amount of time whoever is at fault.
			return {
				kind: 'defer',
				origin: deferOrigin,
				reason: result['reason'] as MtaDeferReason,
				retryAfterMs: clampRetryAfterMs(
					typeof retryAfterMs === 'number' ? retryAfterMs : undefined,
					LOCAL_DEFER_MS
				),
			};
		}
		// THE UNRECOGNISED ANSWER, deliberately beside the malformed-body and
		// timeout cases: a body we cannot fully validate is a body we did not
		// understand, and an answer we did not understand is not an observation
		// about this identity. A NEW DEFER REASON ON THE MTA SIDE THEREFORE LANDS
		// HERE AND STOPS BEING COUNTED until it is added to
		// `MTA_DEFER_REASON_ORIGIN` with an origin beside it — the two sides change
		// together, which is the safe direction (a reason nobody vouched for cannot
		// halt a cell) but never a silent one.
		return { kind: 'defer', retryAfterMs: LOCAL_DEFER_MS, origin: 'local' };
	} catch {
		// The request never got an answer: refused, reset, or aborted by the
		// timeout above.
		return UNREACHABLE_DEFER;
	} finally {
		clearTimeout(timeout);
	}
}
