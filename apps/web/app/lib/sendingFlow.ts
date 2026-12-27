/**
 * How mail leaves Owlat, as a picture and as sentences: the path an email takes
 * first, and what happens to it when that path has no room or is closed.
 *
 * The backend answers with facts (`delivery/sendingFlow.ts`); what they mean for the
 * person looking is decided here once, so the picture, the sentences below it and
 * the compact version on the delivery hub cannot tell different stories.
 */

import type { FunctionReturnType } from 'convex/server';
// TYPE-ONLY: this needs the query's return shape, never the client.
import type { api } from '@owlat/api';
import type { LocalizedText } from '~/utils/localizedText';

export type SendingFlow = FunctionReturnType<typeof api.delivery.sendingFlow.getSendingFlow>;
export type FlowStream = SendingFlow['streams'][number];
export type FlowFallback = NonNullable<FlowStream['fallback']>;
export type FlowRelay = SendingFlow['relays'][number];

export type FlowTone = 'success' | 'warning' | 'error' | 'neutral';

export interface FlowState {
	readonly label: LocalizedText;
	readonly tone: FlowTone;
}

const K = 'components.delivery.sendingFlow';

type FormatNumber = (value: number) => string;

/**
 * What takes over when our own server cannot send an email now:
 * - `overflow`: a provider takes all of it, right away.
 * - `outages`: a provider takes over for outages, and today's rest waits.
 * - `waits`: a provider is chosen and does not take this mail now (`waitReason`).
 * - `queue`: nobody, so it waits.
 */
export type FlowBranch = 'overflow' | 'outages' | 'waits' | 'queue';

export function flowBranch(flow: SendingFlow, stream: FlowStream): FlowBranch {
	const { fallback } = stream;
	if (!fallback) return 'queue';
	if (waitReason(flow, fallback)) return 'waits';
	return fallback.takesOverflow ? 'overflow' : 'outages';
}

/**
 * Why the chosen provider does not take over now:
 * - `notReady`: it cannot send for us yet.
 * - `quotaUsed`: campaigns have used up their part of its account today.
 * - `port25`: our server takes the mail anyway, because it does not notice the block.
 * - `notAllowed`: our server is away and did not say before that mail may go elsewhere.
 */
type WaitReason = 'notReady' | 'quotaUsed' | 'port25' | 'notAllowed';

function waitReason(flow: SendingFlow, fallback: FlowFallback): WaitReason | null {
	if (!canCarry(flow, fallback)) return 'notReady';
	const { block, isRelayAllowed } = flow.ownServer;
	if (block === 'port25Blocked') return 'port25';
	if (block === 'unreachable' && !isRelayAllowed) return 'notAllowed';
	return fallback.state === 'quota_used' ? 'quotaUsed' : null;
}

/** A fallback works for the domains that are ready there, even if others are not. */
function canCarry(flow: SendingFlow, fallback: FlowFallback): boolean {
	if (fallback.state === 'not_connected' || fallback.state === 'not_on_route') return false;
	return relayOf(flow, fallback)?.domains.some((domain) => domain.isReady) ?? false;
}

export function relayOf(flow: SendingFlow, fallback: FlowFallback): FlowRelay | undefined {
	return flow.relays.find((relay) => relay.kind === fallback.kind);
}

export function ownServerState({ ownServer }: SendingFlow): FlowState {
	const tone = {
		ready: 'success',
		warming: 'warning',
		blocked: 'error',
		absent: 'neutral',
	} as const;
	return { label: `${K}.own.state.${ownServer.state}`, tone: tone[ownServer.state] };
}

export function fallbackState(flow: SendingFlow, fallback: FlowFallback): FlowState {
	const reason = waitReason(flow, fallback);
	if (reason === 'port25' || reason === 'notAllowed') {
		return { label: `${K}.fallback.held`, tone: 'warning' };
	}
	const { state } = fallback;
	const tone = {
		ready: 'success',
		limits_unknown: 'warning',
		quota_used: 'warning',
		no_domain: 'warning',
		domain_unconfirmed: 'warning',
		not_connected: 'error',
		not_on_route: 'error',
	} as const;
	return { label: `${K}.fallback.state.${state}`, tone: tone[state] };
}

/** Our server's share of today, for the meter. Null without a daily amount. */
export function ownServerMeter({ ownServer }: SendingFlow, format: FormatNumber) {
	const { warmup } = ownServer;
	if (!warmup) return null;
	const { sentToday, capToday, day, days, isHalted } = warmup;
	return {
		percent: capToday > 0 ? Math.min(100, (sentToday / capToday) * 100) : 100,
		label: {
			key: `${K}.own.meter`,
			params: { sent: format(sentToday), cap: format(capToday) },
		},
		note: isHalted
			? `${K}.own.halted`
			: { key: `${K}.own.day`, params: { day: format(day), days: format(days) } },
	};
}

export function relayUsage(relay: FlowRelay, format: FormatNumber): LocalizedText {
	const sent = format(relay.sentToday);
	return relay.maxPer24Hours === null
		? { key: `${K}.fallback.sent`, params: { sent } }
		: { key: `${K}.fallback.sentOf`, params: { sent, max: format(relay.maxPer24Hours) } };
}

/** The message types that go the same way share one picture; else each has its own. */
export function flowGroups(flow: SendingFlow): FlowStream[] {
	const route = (stream: FlowStream) =>
		JSON.stringify([
			stream.path,
			stream.providers,
			stream.fallback?.kind,
			flowBranch(flow, stream),
		]);
	const [first] = flow.streams;
	// Campaigns stand for all of them: they are what a daily amount holds up.
	const campaign = flow.streams.find((stream) => stream.messageType === 'campaign') ?? first;
	const isAlike = flow.streams.every((stream) => first && route(stream) === route(first));
	return isAlike && campaign ? [campaign] : [...flow.streams];
}

/** Why a chosen fallback does not take over now. Null while it does, and without one. */
export function waitNote(flow: SendingFlow, { fallback }: FlowStream): LocalizedText | null {
	const reason = fallback && waitReason(flow, fallback);
	if (!reason) return null;
	const variant =
		reason !== 'notReady'
			? `held.${reason}`
			: flow.ownServer.state === 'warming'
				? 'waits'
				: 'waitsReady';
	return { key: `${K}.steps.${variant}`, params: { provider: fallback.label } };
}

/** What happens to an email, one sentence per step. */
export function flowSteps(
	flow: SendingFlow,
	stream: FlowStream,
	format: FormatNumber
): LocalizedText[] {
	const providers = stream.providers.join(', ');
	if (stream.path === 'none') return [`${K}.steps.none`];
	if (stream.path === 'relay') {
		return [
			{ key: `${K}.steps.relayFirst`, params: { provider: providers } },
			`${K}.steps.deadline`,
		];
	}

	const { ownServer } = flow;
	const branch = flowBranch(flow, stream);
	const provider = stream.fallback?.label ?? '';
	// A blocked server is held up by the outage, whatever is left of its daily amount.
	const isWarming = ownServer.state === 'warming';
	const steps: LocalizedText[] = [];
	if (stream.path === 'split') steps.push({ key: `${K}.steps.split`, params: { providers } });

	if (ownServer.state === 'blocked') {
		steps.push(`${K}.steps.blocked.${ownServer.block ?? 'unreachable'}`);
	} else if (ownServer.warmup) {
		steps.push({
			key: `${K}.steps.warming`,
			params: { cap: format(ownServer.warmup.capToday) },
		});
	} else if (stream.path === 'own') steps.push(`${K}.steps.ownFirst`);

	// Without a daily amount only an outage keeps mail from our server.
	const variant = branch === 'overflow' || isWarming ? branch : `${branch}Ready`;
	steps.push(waitNote(flow, stream) ?? { key: `${K}.steps.${variant}`, params: { provider } });
	if (branch === 'overflow' && isWarming) {
		steps.push({ key: `${K}.steps.growing`, params: { provider } });
	}
	steps.push(`${K}.steps.deadline`);
	return steps;
}

/** When the branch below our server is taken, on the line that leads to it. */
export function flowTrigger(flow: SendingFlow, stream: FlowStream): LocalizedText {
	const isOutageOnly = flow.ownServer.warmup === null || flowBranch(flow, stream) === 'outages';
	return isOutageOnly ? `${K}.trigger.outage` : `${K}.trigger.any`;
}

export interface FallbackDomains {
	/** The domains the provider may not send for yet. */
	readonly open: FlowRelay['domains'];
	readonly ready: FlowRelay['domains'];
}

export function fallbackDomains(relay: FlowRelay): FallbackDomains {
	return {
		open: relay.domains.filter((domain) => !domain.isReady),
		ready: relay.domains.filter((domain) => domain.isReady),
	};
}
