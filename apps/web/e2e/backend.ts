import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { isRecord } from '@owlat/shared/utils/guards';
import {
	composeArgs,
	resolveCheckoutStack,
	type CheckoutStack,
} from '../../../scripts/dev-stack/checkout';
import { readEnvFile } from '../../../scripts/dev-stack/envFile';
import {
	loadOrCreateSecrets,
	type DevStackPaths,
	type DevStackSecrets,
} from '../../../scripts/dev-stack/state';
import { redactForReport } from './reportRedaction';
import type { NamedSecret } from './scanReportSecrets';
import { storageStateSecrets } from './sessionSecrets';
import { STORAGE_STATE } from './storage-state';

/**
 * The Convex backend the suite runs against: this checkout's dev stack,
 * started with `bun run dev:stack up --backend-only`. Its container, the state
 * Docker has for it, and the credentials its log must not show.
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

export const START_BACKEND = 'bun run dev:stack up --backend-only';

/** What `docker inspect` says about the backend's container. */
export interface BackendState {
	readonly running: boolean;
	readonly exitCode: number;
	/** The kernel killed a process of the container because memory ran out. */
	readonly oomKilled: boolean;
	/** The health check's verdict (`healthy`, `unhealthy`, `starting`), if any. */
	readonly health: string | undefined;
	readonly startedAt: string;
	readonly finishedAt: string;
}

export function checkoutStack(): CheckoutStack {
	return resolveCheckoutStack(ROOT, process.env);
}

/** The stack's secrets, or undefined when no stack was ever started here. */
export function stackSecrets(stack: CheckoutStack): DevStackSecrets | undefined {
	const file = stack.paths.secretsFile;
	return existsSync(file) ? loadOrCreateSecrets(file) : undefined;
}

export function parseBackendState(json: string): BackendState {
	const state: unknown = JSON.parse(json);
	if (!isRecord(state) || typeof state['Running'] !== 'boolean') {
		throw new Error('docker inspect did not return a container state');
	}
	const health = state['Health'];
	return {
		running: state['Running'],
		exitCode: Number(state['ExitCode']),
		oomKilled: state['OOMKilled'] === true,
		health: isRecord(health) ? String(health['Status']) : undefined,
		startedAt: String(state['StartedAt']),
		finishedAt: String(state['FinishedAt']),
	};
}

/** One line on what the backend is doing, or how it ended; undefined: no container left. */
export function describeBackend(state: BackendState | undefined): string {
	if (!state) return 'its container was removed';
	if (state.running) {
		const health = state.health ? `, health check: ${state.health}` : '';
		const oom = state.oomKilled ? ', and one of its processes was killed for memory' : '';
		return `running${health}${oom}`;
	}
	if (state.oomKilled) return `killed because memory ran out (exit code ${state.exitCode})`;
	// 128 + 9: something sent SIGKILL, and Docker did not see memory run out.
	if (state.exitCode === 137) return 'killed with SIGKILL (exit code 137)';
	return `stopped with exit code ${state.exitCode}`;
}

/** The backend's container id, also when it has stopped; undefined without one. */
export function backendContainer(stack: CheckoutStack): string | undefined {
	if (!existsSync(stack.paths.composeEnv)) return undefined;
	const result = spawnSync('docker', composeArgs(stack, 'ps', '--all', '--quiet', 'convex'), {
		encoding: 'utf8',
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`docker compose ps failed: ${result.stderr.trim()}`);
	return result.stdout.trim() || undefined;
}

/** The container's state, or undefined once the container has been removed. */
export function inspectBackend(container: string): BackendState | undefined {
	const result = spawnSync('docker', ['inspect', '--format', '{{json .State}}', container], {
		encoding: 'utf8',
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		if (/no such (object|container)/i.test(result.stderr)) return undefined;
		throw new Error(`docker inspect failed: ${result.stderr.trim()}`);
	}
	return parseBackendState(result.stdout);
}

/**
 * The secrets a stack generated for itself, and its backend's admin key, read
 * from the stack's own files. Both the redaction of the backend's log and the
 * scan of the report take them from here, so neither can miss one the other
 * knows. Empty without a stack; throws on a secrets file it cannot read.
 */
export function stackCredentials(
	paths: Pick<DevStackPaths, 'secretsFile' | 'stageEnv'>
): NamedSecret[] {
	const credentials: NamedSecret[] = [];
	if (existsSync(paths.secretsFile)) {
		const secrets: unknown = JSON.parse(readFileSync(paths.secretsFile, 'utf8'));
		if (!isRecord(secrets)) throw new Error('the stack secrets file does not hold an object');
		for (const [label, value] of Object.entries(secrets)) {
			credentials.push({ label, value: String(value) });
		}
	}
	const adminKey = readEnvFile(paths.stageEnv)['CONVEX_SELF_HOSTED_ADMIN_KEY'];
	if (adminKey) {
		credentials.push({ label: 'adminKey', value: adminKey });
		// The key is `<instance name>|<key>`, and the part after the bar is the secret.
		credentials.push({ label: 'adminKey', value: adminKey.split('|').at(-1) ?? adminKey });
	}
	return credentials;
}

/** {@link stackCredentials}, plus the session the setup project saved. */
export function runCredentials(stack: CheckoutStack): NamedSecret[] {
	const session = existsSync(STORAGE_STATE)
		? storageStateSecrets(readFileSync(STORAGE_STATE, 'utf8'))
		: [];
	return [...stackCredentials(stack.paths), ...session];
}

/**
 * `log` as plain text, with every one of `credentials`, and anything shaped like
 * a JWT, replaced.
 */
export function redactLog(log: string, credentials: readonly NamedSecret[]): string {
	// Longest first, so a value that contains another one is replaced whole.
	const ordered = credentials
		.filter(({ value }) => value.length > 0)
		.sort((a, b) => b.value.length - a.value.length);
	// Colour codes go first: one inside a credential would hide it.
	let result = stripVTControlCharacters(log);
	for (const { label, value } of ordered) result = result.replaceAll(value, `[${label}]`);
	return redactForReport(result);
}

/**
 * The last `count` lines of a redacted log that say something about the backend
 * itself. It logs every request at INFO, and those lines would push the rest out.
 */
export function notableLines(log: string, count: number): string[] {
	return log
		.split('\n')
		.filter((line) => line.trim() !== '' && !/^\S+\s+INFO /.test(line))
		.slice(-count);
}
