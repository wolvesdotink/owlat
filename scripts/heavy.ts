/**
 * Runs one heavy command at a time per slot, once enough memory is free.
 *
 *   bun run heavy -- npx vitest run --maxWorkers=4
 *   HEAVY_MB=9000 bun run heavy -- bun run --cwd apps/web typecheck
 *
 * Every checkout on the machine shares the slots: one for each 12 GB of memory,
 * between one and four. A command starts when it holds a slot and HEAVY_MB (6000
 * by default, less on a small machine) can still be used. It gives up after
 * HEAVY_WAIT_MINUTES (60) with exit status 75, and otherwise ends with the
 * command's own status. In CI, and inside another heavy command, it runs the
 * command straight away.
 *
 * A slot is a listening port on the loopback address. The kernel closes it when
 * the holder dies, however it dies, so a killed run never leaves a stale lock.
 * Nothing is held while waiting for memory: a big command that does not fit yet
 * must not block a smaller one that does.
 */
import { spawn } from 'node:child_process';
import { connect, createServer, type Server } from 'node:net';
import { constants, totalmem } from 'node:os';
import { usableMemoryMb } from './usable-memory';

const FIRST_PORT = 47_610;
const GREETING = 'owlat-heavy ';
const NESTED = 'OWLAT_HEAVY_SLOT';
const POLL_MS = 2_000;
/**
 * A command takes this long to grow to its full size. Until then its memory
 * still reads as free, so the next command may not be admitted against it.
 */
const SETTLE_MS = 45_000;
export const EXIT_GAVE_UP = 75;

/** Resolves to a held port, or undefined when another process has it. */
export function hold(port: number, label: string): Promise<Server | undefined> {
	return new Promise((resolve, reject) => {
		const server = createServer((socket) => {
			socket.on('error', () => socket.destroy());
			socket.end(`${GREETING}${label}\n`);
		});
		server.once('error', (error: NodeJS.ErrnoException) =>
			error.code === 'EADDRINUSE' ? resolve(undefined) : reject(error)
		);
		server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(server));
	});
}

const release = (server: Server) => new Promise<void>((done) => server.close(() => done()));

/** What the holder of a port says it runs, for the waiting message. */
export function holder(port: number): Promise<string> {
	return new Promise((resolve) => {
		let text = '';
		const socket = connect({ port, host: '127.0.0.1' });
		socket.setEncoding('utf8');
		socket.setTimeout(1_000, () => socket.destroy());
		socket.on('data', (chunk) => (text += chunk));
		socket.on('error', () => socket.destroy());
		socket.on('close', () =>
			resolve(
				text.startsWith(GREETING)
					? text.slice(GREETING.length).trim()
					: `port ${port} belongs to another program`
			)
		);
	});
}

export const slotCount = (totalMb: number) =>
	Math.max(1, Math.min(4, Math.floor(totalMb / 12_000)));

/** A machine with little memory could never offer the default. */
export const memoryNeeded = (asked: string | undefined, totalMb: number) =>
	Number(asked) || Math.min(6_000, Math.floor(totalMb * 0.4));

export interface Admission {
	slot: Server;
	/** Held until the command has grown to its size. */
	gate: Server;
}

export interface Queue {
	/** The first port is the admission gate, the others are the slots. */
	ports: number[];
	needMb: number;
	label: string;
	freeMb: () => number;
}

/** One attempt: a slot, or why there is none. */
export async function tryAdmit(queue: Queue): Promise<Admission | string> {
	const [gatePort = 0, ...slotPorts] = queue.ports;
	const gate = await hold(gatePort, queue.label);
	if (!gate) return `another command is starting: ${await holder(gatePort)}`;
	const free = queue.freeMb();
	if (free < queue.needMb) {
		await release(gate);
		return `${free} MB usable, ${queue.needMb} MB needed`;
	}
	for (const port of slotPorts) {
		const slot = await hold(port, queue.label);
		if (slot) return { slot, gate };
	}
	await release(gate);
	const running = await Promise.all(slotPorts.map(holder));
	return `every slot is taken: ${running.join('; ')}`;
}

function run(command: string[]): Promise<number> {
	return new Promise((resolve) => {
		const [bin = '', ...args] = command;
		const child = spawn(bin, args, { stdio: 'inherit', env: { ...process.env, [NESTED]: '1' } });
		const forward = (signal: NodeJS.Signals) => child.kill(signal);
		for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, forward);
		child.on('error', (error) => {
			console.error(`heavy: could not start ${bin}: ${error.message}`);
			resolve(127);
		});
		child.on('exit', (code, signal) => {
			if (signal === 'SIGKILL')
				console.error('heavy: the command was killed, most likely because memory ran out');
			resolve(code ?? 128 + (signal ? constants.signals[signal] : 0));
		});
	});
}

async function main(command: string[]): Promise<number> {
	if (command.length === 0) {
		console.error('usage: bun run heavy -- <command> [args...]');
		return 2;
	}
	if (process.env['CI'] || process.env[NESTED]) return run(command);

	const totalMb = totalmem() / 1024 / 1024;
	const queue: Queue = {
		ports: Array.from({ length: slotCount(totalMb) + 1 }, (_, index) => FIRST_PORT + index),
		needMb: memoryNeeded(process.env['HEAVY_MB'], totalMb),
		label: `${command.join(' ').slice(0, 80)} (pid ${process.pid})`,
		freeMb: usableMemoryMb,
	};
	const minutes = Number(process.env['HEAVY_WAIT_MINUTES']) || 60;
	const deadline = Date.now() + minutes * 60_000;
	let said = 0;
	for (;;) {
		const admission = await tryAdmit(queue);
		if (typeof admission !== 'string') {
			setTimeout(() => admission.gate.close(), SETTLE_MS).unref();
			return run(command);
		}
		if (Date.now() >= deadline) {
			console.error(`heavy: gave up after ${minutes} minutes, ${admission}`);
			return EXIT_GAVE_UP;
		}
		if (Date.now() - said >= 60_000) {
			console.error(`heavy: waiting, ${admission}`);
			said = Date.now();
		}
		await new Promise((next) => setTimeout(next, POLL_MS + Math.random() * POLL_MS));
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	process.exit(await main(args[0] === '--' ? args.slice(1) : args));
}
