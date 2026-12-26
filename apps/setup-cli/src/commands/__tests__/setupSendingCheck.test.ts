import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SendingPreflight } from '@owlat/shared/sendingPreflight';

const clack = vi.hoisted(() => ({
	log: { info: vi.fn(), warn: vi.fn(), message: vi.fn() },
	spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() })),
}));
vi.mock('@clack/prompts', () => clack);

import { createReporter, parseProgressLine } from '../../lib/progress';
import {
	checkSendingBeforeChoice,
	reportSendingCheck,
	sendingCheckLines,
} from '../setupSendingCheck';

const READY: SendingPreflight = {
	address: '192.0.2.10',
	port25: 'open',
	reverseDns: 'ok',
	ptrNames: ['mail.example.com'],
	blocklists: [
		{ name: 'Spamhaus', status: 'clean' },
		{ name: 'Barracuda', status: 'unknown' },
	],
	problems: [],
	recommendation: 'direct',
};

const BLOCKED: SendingPreflight = {
	...READY,
	port25: 'blocked',
	problems: [
		{
			id: 'port25_blocked',
			message: 'Outbound port 25 is blocked: every probe was dropped silently.',
			nextAction: 'Ask your provider to open outbound TCP/25 for this server.',
		},
	],
	recommendation: 'relay',
};

beforeEach(() => vi.clearAllMocks());

describe('sendingCheckLines', () => {
	it('says a ready server may send itself, and that the names must match', () => {
		const text = sendingCheckLines(READY).join('\n');
		expect(text).toContain('Outgoing port 25: open');
		expect(text).toContain('192.0.2.10 is mail.example.com, and the name points back');
		expect(text).toContain('Blocklists: not listed by Spamhaus; could not check Barracuda');
		expect(text).toContain('your own MTA and a relay are both good choices');
	});

	it('recommends a relay and says what to change to send directly', () => {
		const text = sendingCheckLines(BLOCKED).join('\n');
		expect(text).toContain('Outgoing port 25: blocked');
		expect(text).toContain('Recommended: send through a relay');
		expect(text).toContain('Ask your provider to open outbound TCP/25');
		expect(text).toContain('You can still choose your own MTA');
		expect(text).toContain('https://docs.owlat.app/guide/sending-from-a-vps');
	});

	it('keeps "could not check" apart from "blocked" and "listed"', () => {
		const text = sendingCheckLines({
			...READY,
			address: null,
			port25: 'unknown',
			reverseDns: 'unknown',
			ptrNames: [],
			blocklists: [],
			recommendation: 'unknown',
		}).join('\n');
		expect(text).toContain('Outgoing port 25: could not check (this does not mean it is blocked)');
		expect(text).toContain('Reverse DNS (PTR): could not check');
		expect(text).toContain('Blocklists: could not check');
		expect(text).toContain('public address of this server could not be read');
		expect(text).not.toMatch(/Recommended|listed by/);
	});
});

describe('checkSendingBeforeChoice', () => {
	it('names who is contacted, checks the configured addresses and returns the advice', async () => {
		const run = vi.fn(async () => BLOCKED);
		await expect(
			checkSendingBeforeChoice({ IP_POOLS_TRANSACTIONAL: '192.0.2.10' }, run)
		).resolves.toBe('relay');
		expect(run).toHaveBeenCalledWith(['192.0.2.10', '']);
		expect(clack.log.info).toHaveBeenCalledWith(
			expect.stringMatching(/Gmail, Outlook and Yahoo.*without sending mail.*blocklists/)
		);
		expect(clack.log.warn).toHaveBeenCalledWith(expect.stringContaining('port 25: blocked'));
	});
});

describe('reportSendingCheck', () => {
	const env = { EMAIL_PROVIDER: 'mta', IP_POOLS_TRANSACTIONAL: '192.0.2.10' };

	async function eventsOf(result: SendingPreflight, forEnv: Record<string, string> = env) {
		const run = vi.fn(async () => result);
		const lines: string[] = [];
		const reporter = createReporter({ json: true, write: (line) => lines.push(line) });
		await reportSendingCheck(forEnv, reporter, run);
		return { run, events: lines.map((line) => parseProgressLine(line)) };
	}

	it('marks the step with a warning and logs what to change', async () => {
		const { run, events } = await eventsOf(BLOCKED);
		expect(run).toHaveBeenCalledWith(['192.0.2.10', '']);
		expect(events.at(-1)).toMatchObject({
			event: 'step',
			id: 'preflight',
			status: 'ok',
			warn: true,
			detail: expect.stringContaining('Outbound port 25 is blocked'),
		});
		expect(events).toContainEqual(
			expect.objectContaining({
				event: 'log',
				stream: 'stderr',
				line: expect.stringContaining('Ask your provider to open outbound TCP/25'),
			})
		);
	});

	it('closes the step without a warning when nothing speaks against sending', async () => {
		const { events } = await eventsOf(READY);
		expect(events.at(-1)).toMatchObject({ id: 'preflight', status: 'ok' });
		expect(events.at(-1)).not.toHaveProperty('warn');
	});

	it('checks nothing for an install that sends through a relay', async () => {
		const { run, events } = await eventsOf(BLOCKED, { EMAIL_PROVIDER: 'smtp' });
		expect(run).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});
});
