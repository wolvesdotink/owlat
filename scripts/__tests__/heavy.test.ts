/**
 * scripts/heavy.ts limits the memory-hungry checks of every checkout on one
 * machine. A slot that leaked, or a command admitted without room, would bring
 * back what it exists to stop, so these cases hold real ports.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo, Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { hold, holder, memoryNeeded, type Queue, slotCount, tryAdmit } from '../heavy';

const SCRIPT = join(fileURLToPath(new URL('..', import.meta.url)), 'heavy.ts');
const open: Server[] = [];
const keep = <T extends Server | undefined>(server: T): T => {
	if (server) open.push(server);
	return server;
};
const close = (server: Server) => new Promise((done) => server.close(done));
afterEach(async () => {
	await Promise.all(open.splice(0).map(close));
});

/** Ports the system just handed out, so they are free on any machine. */
async function freePorts(count: number): Promise<number[]> {
	const servers = await Promise.all(Array.from({ length: count }, () => hold(0, '')));
	const ports = servers.map((server) => (server!.address() as AddressInfo).port);
	await Promise.all(servers.map((server) => close(server!)));
	return ports;
}

const queue = async (slots: number, overrides: Partial<Queue> = {}): Promise<Queue> => ({
	ports: await freePorts(slots + 1),
	needMb: 6_000,
	label: 'typecheck',
	freeMb: () => 8_000,
	...overrides,
});

async function admit(q: Queue) {
	const admission = await tryAdmit(q);
	if (typeof admission === 'string') throw new Error(admission);
	keep(admission.slot);
	keep(admission.gate);
	return admission;
}

describe('the heavy queue', () => {
	it('admits nobody else while a command is still growing', async () => {
		const q = await queue(2);
		await admit(q);
		expect(await tryAdmit(q)).toBe('another command is starting: typecheck');
	});

	it('gives out each slot once and names who has them', async () => {
		const q = await queue(1);
		const first = await admit(q);
		await close(first.gate);
		expect(await tryAdmit({ ...q, label: 'second' })).toBe('every slot is taken: typecheck');
		await close(first.slot);
		await admit({ ...q, label: 'second' });
	});

	it('holds nothing while a command waits for memory, so a smaller one can pass', async () => {
		const q = await queue(1, { freeMb: () => 4_000 });
		expect(await tryAdmit(q)).toBe('4000 MB usable, 6000 MB needed');
		await admit({ ...q, needMb: 3_000 });
	});

	it('gets the slot back when the holder is killed', async () => {
		const [port = 0] = await freePorts(1);
		const child = spawn(
			process.execPath,
			['-e', `require('net').createServer().listen(${port}, '127.0.0.1', () => console.log('up'))`],
			{ stdio: ['ignore', 'pipe', 'inherit'] }
		);
		await once(child.stdout, 'data');
		expect(await hold(port, '')).toBeUndefined();
		child.kill('SIGKILL');
		await once(child, 'exit');
		expect(keep(await hold(port, ''))).toBeDefined();
	});

	it('says so when a port belongs to another program', async () => {
		const [port = 0] = await freePorts(1);
		expect(await holder(port)).toBe(`port ${port} belongs to another program`);
	});
});

describe('sizes', () => {
	it('has one slot for each 12 GB, between one and four', () => {
		expect([8_000, 16_000, 32_000, 128_000].map(slotCount)).toEqual([1, 1, 2, 4]);
	});

	it('asks for less on a small machine unless told otherwise', () => {
		expect(memoryNeeded(undefined, 32_000)).toBe(6_000);
		expect(memoryNeeded(undefined, 8_000)).toBe(3_200);
		expect(memoryNeeded('9000', 8_000)).toBe(9_000);
	});
});

describe('the command', () => {
	const heavy = (...args: string[]) =>
		spawnSync('bun', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, CI: '1' } });

	it('keeps its output and exit status', () => {
		const run = heavy('--', 'bash', '-c', 'echo out; exit 3');
		expect({ status: run.status, stdout: run.stdout }).toEqual({ status: 3, stdout: 'out\n' });
	});

	it('is reported as killed when it was', () => {
		const run = heavy('--', 'bash', '-c', 'kill -9 $$');
		expect(run.status).toBe(137);
		expect(run.stderr).toContain('memory ran out');
	});

	it('is required', () => {
		expect(heavy().status).toBe(2);
	});
});
