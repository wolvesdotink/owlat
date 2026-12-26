import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SmtpClientModule from '@owlat/smtp-client';

/**
 * What a relay's refusal at login becomes on the send, over a real socket: the
 * reply text has to survive the SMTP client for a limit to be told apart from a
 * fault of the relay. Only TLS is taken out, because the peer is a plain
 * loopback server.
 */
vi.mock('@owlat/smtp-client', async (importOriginal) => {
	const actual = await importOriginal<typeof SmtpClientModule>();
	return {
		...actual,
		sendMessage: (options: Parameters<typeof actual.sendMessage>[0]) =>
			actual.sendMessage({
				...options,
				connect: { ...options.connect, tlsMode: 'none', requireTls: false },
			}),
	};
});

import { EmailErrorCode } from '../../errors';
import type { SendTransportRecord } from '../../transports';
import { _resetSmtpConfigCacheForTests, smtpSendProvider } from '../index';

const TRANSPORT = {
	id: 'smtp',
	kind: 'smtp',
	instanceKey: null,
	label: 'SMTP relay',
} as unknown as SendTransportRecord;

let server: net.Server | undefined;

/** A relay that answers every AUTH command with `reply`. */
async function startRelay(reply: string): Promise<void> {
	const relay = net.createServer((socket) => {
		socket.on('error', () => {});
		socket.write('220 relay.example.net ready\r\n');
		socket.on('data', (chunk) => {
			const command = chunk.toString('utf8');
			if (/^EHLO/i.test(command)) socket.write('250-relay.example.net\r\n250 AUTH PLAIN\r\n');
			else if (/^AUTH/i.test(command)) socket.write(reply);
			else socket.write('221 bye\r\n');
		});
	});
	server = relay;
	await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
	vi.stubEnv('SMTP_RELAY_PORT', String((relay.address() as AddressInfo).port));
}

beforeEach(() => {
	_resetSmtpConfigCacheForTests();
	vi.stubEnv('SMTP_RELAY_HOST', '127.0.0.1');
	vi.stubEnv('SMTP_RELAY_USERNAME', 'user');
	vi.stubEnv('SMTP_RELAY_PASSWORD', 'relay-password');
	vi.stubEnv('EHLO_HOSTNAME', 'mail.example.com');
});
afterEach(() => {
	server?.close();
	server = undefined;
	vi.unstubAllEnvs();
	_resetSmtpConfigCacheForTests();
});

describe('smtpSendProvider.sendEmail — a relay that refuses the login', () => {
	it.each([
		['451 Authentication failed: Maximum credits exceeded', EmailErrorCode.RATE_LIMIT],
		['454 4.7.0 Too many login attempts, please try again later.', EmailErrorCode.RATE_LIMIT],
		['432 4.3.2 Concurrent connections limit exceeded.', EmailErrorCode.RATE_LIMIT],
		// Wrapped by the relay in the middle of the phrase.
		['451-4.7.0 Maximum credits\r\n451 4.7.0 exceeded', EmailErrorCode.RATE_LIMIT],
		// The relay's own fault, which waits as an outage does.
		['454 4.7.0 Temporary authentication failure', EmailErrorCode.SERVER_ERROR],
		['535 5.7.8 Authentication credentials invalid', EmailErrorCode.AUTH_FAILED],
	])('reads %j as %s', async (reply, expected) => {
		await startRelay(`${reply}\r\n`);
		const attempt = await smtpSendProvider.sendEmail(TRANSPORT, {
			to: 'subscriber@example.com',
			from: 'Newsletter <news@example.com>',
			subject: 'Weekly digest',
			html: '<p>Hello</p>',
			text: 'Hello',
		});
		expect(attempt).toMatchObject({ success: false, errorCode: expected });
	});
});
