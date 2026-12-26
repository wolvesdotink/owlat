import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SendingPreflight } from '@owlat/shared/sendingPreflight';

const clack = vi.hoisted(() => ({
	log: { info: vi.fn(), warn: vi.fn(), message: vi.fn() },
	spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() })),
}));
vi.mock('@clack/prompts', () => clack);

import { checkSendingBeforeChoice, sendingCheckLines } from '../setupSendingCheck';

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
