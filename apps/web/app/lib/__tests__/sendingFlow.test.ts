/** What the picture and its sentences claim, for each way an email can go. */
import { describe, expect, it } from 'vitest';
import {
	fallbackState,
	flowBranch,
	flowGroups,
	flowSteps,
	flowTrigger,
	ownServerMeter,
	relayUsage,
	type SendingFlow,
} from '../sendingFlow';
import { createTestI18n, localizedWith } from '~/__tests__/i18n';
import {
	resendFallback,
	resendRelay,
	sendingFlow,
	streamOf,
	WARMING,
} from '~/__tests__/sendingFlowFixture';

const localized = localizedWith(createTestI18n().global.t);
const format = (value: number) => value.toLocaleString('en');
const READY = {
	state: 'ready',
	block: null,
	warmup: null,
	sentToday: 9_000,
	isRelayAllowed: true,
} as const;
const BLOCKED = { ...WARMING, state: 'blocked', block: 'unreachable' } as const;

const NOT_ALLOWED = { ...BLOCKED, isRelayAllowed: false } as const;
const PORT_25 = { ...BLOCKED, block: 'port25Blocked' } as const;

const steps = (flow: SendingFlow) =>
	flowSteps(flow, flow.streams[1]!, format).map(localized).join('\n');

describe('what takes over', () => {
	it.each([
		['queue', sendingFlow()],
		['overflow', sendingFlow({ fallback: resendFallback() })],
		['outages', sendingFlow({ fallback: resendFallback({ takesOverflow: false }) })],
		['overflow', sendingFlow({ fallback: resendFallback() }, { ownServer: BLOCKED })],
		['waits', sendingFlow({ fallback: resendFallback() }, { ownServer: NOT_ALLOWED })],
		['waits', sendingFlow({ fallback: resendFallback() }, { ownServer: PORT_25 })],
		['waits', sendingFlow({ fallback: resendFallback({ state: 'quota_used' }) })],
		['waits', sendingFlow({ fallback: resendFallback({ state: 'not_connected' }) })],
		[
			'waits',
			sendingFlow(
				{ fallback: resendFallback({ state: 'domain_unconfirmed' }) },
				{ relays: [resendRelay({ domains: [] })] }
			),
		],
	] as const)('is %s', (branch, flow) => {
		expect(flowBranch(flow, flow.streams[1]!)).toBe(branch);
	});

	it('is the provider while one of two domains is ready there', () => {
		const [ready] = resendRelay().domains;
		const flow = sendingFlow(
			{ fallback: resendFallback({ state: 'domain_unconfirmed' }) },
			{ relays: [resendRelay({ domains: [ready!, { ...ready!, isReady: false }] })] }
		);
		expect(flowBranch(flow, flow.streams[1]!)).toBe('overflow');
	});
});

describe('the sentences', () => {
	it('say that a large campaign takes days without a fallback', () => {
		const text = steps(sendingFlow());
		expect(text).toContain('at most 700 emails today');
		expect(text).toContain('A large campaign can take many days');
	});

	it('say that nothing waits while a fallback takes the rest', () => {
		const text = steps(sendingFlow({ fallback: resendFallback() }));
		expect(text).toContain('Resend sends the email instead');
		expect(text).toContain('It then sends more itself, and Resend less');
		expect(text).not.toContain('many days');
	});

	it('say that the rest waits when the fallback is for outages only', () => {
		expect(steps(sendingFlow({ fallback: resendFallback({ takesOverflow: false }) }))).toContain(
			"If only today's amount is used up, the email waits for the next day"
		);
	});

	it('speak of the outage, not of the daily amount, while the server is blocked', () => {
		const text = steps(sendingFlow({}, { ownServer: BLOCKED }));
		expect(text).toContain('does not answer right now');
		expect(text).not.toContain("today's amount");
	});

	it.each([
		['port 25 is blocked', { ownServer: PORT_25 }, {}, 'the emails stay with it'],
		['the server allowed nothing', { ownServer: NOT_ALLOWED }, {}, 'only takes over if'],
		['the account is used up', {}, { state: 'quota_used' }, 'all the campaign emails'],
	] as const)('do not promise the fallback while %s', (_case, overrides, fallback, why) => {
		const text = steps(sendingFlow({ fallback: resendFallback(fallback) }, overrides));
		expect(text).toContain(why);
		expect(text).not.toContain('sends the email instead');
	});

	it('mention no daily amount once the server has none', () => {
		const flow = sendingFlow({}, { ownServer: READY });
		expect(steps(flow)).not.toMatch(/today/);
		expect(localized(flowTrigger(flow, flow.streams[1]!))).toBe('Server cannot send');
	});

	it('name the provider that sends first when our server is not used', () => {
		expect(steps(sendingFlow({ path: 'relay', providers: ['Amazon SES'] }))).toContain(
			'The email goes to Amazon SES'
		);
		expect(steps(sendingFlow({ path: 'none', providers: [] }))).toContain('nothing can be sent');
	});

	it('always say what becomes of an email that cannot go out', () => {
		for (const flow of [
			sendingFlow(),
			sendingFlow({ fallback: resendFallback() }),
			sendingFlow({ path: 'relay', providers: ['Amazon SES'] }),
		]) {
			expect(steps(flow)).toContain('No email disappears');
		}
	});
});

describe('the picture', () => {
	it('is one for all message types while they go the same way', () => {
		expect(flowGroups(sendingFlow()).map(({ messageType }) => messageType)).toEqual(['campaign']);
		const differs = sendingFlow();
		differs.streams[0] = streamOf({ messageType: 'transactional', path: 'relay' });
		expect(flowGroups(differs)).toHaveLength(3);
	});

	it('shows campaigns apart while only they have used up the fallback', () => {
		const flow = sendingFlow({ fallback: resendFallback() });
		flow.streams[1] = { ...flow.streams[1]!, fallback: resendFallback({ state: 'quota_used' }) };
		expect(flowGroups(flow)).toHaveLength(3);
	});

	it.each([
		[{ state: 'limits_unknown' }, WARMING, 'Limit unknown'],
		[{}, NOT_ALLOWED, 'Does not take over'],
		[{}, PORT_25, 'Does not take over'],
		[{ state: 'not_connected' }, PORT_25, 'Not connected'],
	] as const)('does not call a fallback ready that is not (%o)', (state, ownServer, words) => {
		const fallback = resendFallback(state);
		const { label, tone } = fallbackState(sendingFlow({ fallback }, { ownServer }), fallback);
		expect(localized(label)).toBe(words);
		expect(tone).not.toBe('success');
	});

	it('fills the meter when the server may send nothing today', () => {
		const { warmup } = WARMING;
		const flow = sendingFlow(
			{},
			{ ownServer: { ...WARMING, warmup: { ...warmup!, capToday: 0, sentToday: 0 } } }
		);
		expect(ownServerMeter(flow, format)?.percent).toBe(100);
		expect(ownServerMeter(sendingFlow({}, { ownServer: READY }), format)).toBeNull();
	});

	it('names a limit of the provider only when there is one', () => {
		expect(localized(relayUsage(resendRelay(), format))).toBe(
			'120 sent today, 50,000 allowed a day'
		);
		expect(localized(relayUsage(resendRelay({ maxPer24Hours: null }), format))).toBe(
			'120 sent today'
		);
	});
});
