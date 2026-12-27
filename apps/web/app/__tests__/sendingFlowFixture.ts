/** What `getSendingFlow` answers for a server that is building trust, with no fallback. */
import type { FlowFallback, FlowStream, SendingFlow } from '~/lib/sendingFlow';

const MESSAGE_TYPES = ['transactional', 'campaign', 'automation'] as const;

type OwnServer = SendingFlow['ownServer'];
export const WARMING: OwnServer = {
	state: 'warming',
	block: null,
	warmup: { day: 5, days: 30, sentToday: 430, capToday: 700, isHalted: false },
	sentToday: 430,
	isRelayAllowed: true,
};

export function streamOf(overrides: Partial<FlowStream> = {}): FlowStream {
	return {
		messageType: 'campaign',
		path: 'own',
		providers: ['Owlat mail server'],
		fallback: null,
		...overrides,
	};
}

export function resendFallback(overrides: Partial<FlowFallback> = {}): FlowFallback {
	return { kind: 'resend', label: 'Resend', state: 'ready', takesOverflow: true, ...overrides };
}

export function resendRelay(
	overrides: Partial<SendingFlow['relays'][number]> = {}
): SendingFlow['relays'][number] {
	return {
		kind: 'resend',
		label: 'Resend',
		isConnected: true,
		sentToday: 120,
		maxPer24Hours: 50_000,
		maxPerSecond: 10,
		isConfirmable: false,
		domains: [
			{ domainId: 'd1' as never, domain: 'example.com', isReady: true },
		] as SendingFlow['relays'][number]['domains'],
		...overrides,
	};
}

/** The same path for every message type. */
export function sendingFlow(
	stream: Partial<FlowStream> = {},
	overrides: Partial<SendingFlow> = {}
): SendingFlow {
	return {
		ownServer: WARMING,
		streams: MESSAGE_TYPES.map((messageType) => streamOf({ ...stream, messageType })),
		relays: stream.fallback ? [resendRelay()] : [],
		candidates: [{ kind: 'resend', label: 'Resend' }],
		...overrides,
	};
}
