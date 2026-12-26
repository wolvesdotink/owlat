import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { detectDefaultRouteAddress, runSendingPreflight } from '../sendingPreflight';

/**
 * How the check reads the host itself: the route lookup and the system
 * resolver, with both Node modules replaced.
 */

const IP = '192.0.2.10';
const HOST = 'mail.example.com';

const host = vi.hoisted(() => ({
	source: { udp4: '0.0.0.0', udp6: '::' } as Record<string, string>,
	resolvePtr: vi.fn(),
}));

vi.mock('node:dgram', () => ({
	createSocket: (type: string) =>
		Object.assign(new EventEmitter(), {
			connect: (_port: number, _host: string, connected: () => void) => connected(),
			address: () => ({ address: host.source[type] }),
			close: () => {},
		}),
}));

vi.mock('node:dns/promises', () => {
	const missing = async () => {
		throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
	};
	return {
		resolveMx: missing,
		resolve4: async (name: string) => (name === HOST ? [IP] : missing()),
		resolve6: missing,
		resolvePtr: host.resolvePtr,
		// What the system resolver makes of `192.0.2.10 mail.example.com mail`
		// in /etc/hosts.
		reverse: async () => ['mail'],
	};
});

beforeEach(() => {
	host.source = { udp4: '0.0.0.0', udp6: '::' };
	host.resolvePtr.mockReset().mockResolvedValue([HOST]);
});

describe('detectDefaultRouteAddress', () => {
	it('reads the wildcard address of an unrouted socket as no route', async () => {
		await expect(detectDefaultRouteAddress('ipv4')).resolves.toBeUndefined();
		await expect(detectDefaultRouteAddress('ipv6')).resolves.toBeUndefined();
	});

	it('returns the source address of a routed socket', async () => {
		host.source['udp4'] = IP;
		await expect(detectDefaultRouteAddress('ipv4')).resolves.toBe(IP);
	});
});

describe('the default reverse lookup', () => {
	it('asks DNS for the PTR record, not the hosts file', async () => {
		host.source['udp4'] = IP;
		const report = await runSendingPreflight();
		expect(host.resolvePtr).toHaveBeenCalledWith('10.2.0.192.in-addr.arpa');
		expect(report).toMatchObject({ reverseDns: 'ok', ptrNames: [HOST] });
	});
});
