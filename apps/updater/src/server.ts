import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '@owlat/shared';
import type { MetricsSource } from '@owlat/shared/nodeMetrics';
import { writeOwnerOnlyFile } from '@owlat/shared/ownerOnlyFile';
import { hasVersionDrift, parseConfiguredVersionFromEnv } from '@owlat/shared/containerHealth';
import { applyEnvUpdates, isRateLimited, isValidIPv4 } from './security.js';
import { readBuildInfo } from './config.js';
import { composePsServices, exec, json, OWLAT_DIR, requireAuth } from './http.js';
import { readJsonBody } from './jsonBody.js';
import { parserDecoder } from '@owlat/worker-protocol/decodeJson';
import { asRecord, readConfigureIpBody } from './requestBodies.js';
import {
	composeArgv,
	recoverStackAfterFailedUp,
	releaseUpdaterReplacement,
	scheduleUpdaterRecreateSafely,
	servicesToRecreate,
} from './rollout.js';
import { handleUpdate } from './update.js';
import { unfinishedRollback } from './rollback.js';
import { handleRollback, handleSnapshotInfo } from './rollbackRoutes.js';
import { handleApplyEnv } from './applyEnv.js';
import { handleApplyProfiles } from './applyProfiles.js';
import { critical } from './lifecycle.js';
import { handlePortChecks } from './portChecks.js';
import { handleProfileState } from './profileState.js';
import {
	exclusively,
	readLastRollout,
	rolloutInProgress,
	type RolloutKind,
} from './rolloutState.js';

// ── Endpoint handlers ──

// ── Helpers ──

/** Rewrite a `.env` file's content line-by-line (preserves comments + ordering). */
function rewriteEnvLines(content: string, transform: (line: string) => string): string {
	return content.split('\n').map(transform).join('\n');
}

async function handleHealth(req: IncomingMessage, res: ServerResponse) {
	// Require authentication on health endpoint to prevent container enumeration
	if (!requireAuth(req, res)) return;

	// Rate limit: max 20 health checks per minute
	if (isRateLimited('health', 20, 60_000)) {
		return json(res, 429, { error: 'Too many health check requests.' });
	}

	// Get running container info
	const { containers, raw } = await composePsServices();

	// `version` below is this container's baked-in OWLAT_VERSION: compose
	// interpolated it when the updater container was CREATED, so it reports what
	// is RUNNING. The CONFIGURED version lives in `.env` and is read here, per
	// request, because the two diverge exactly when nobody recreated the
	// containers — and without both values in the payload no caller can tell.
	let configuredVersion: string | undefined;
	try {
		configuredVersion = parseConfiguredVersionFromEnv(
			readFileSync(join(OWLAT_DIR, '.env'), 'utf-8')
		);
	} catch {
		// An unreadable .env is reported by the other endpoints; /health must
		// still answer with the container facts it does have.
	}

	const build = readBuildInfo();
	json(res, 200, {
		status: 'ok',
		timestamp: Date.now(),
		version: build.version,
		configuredVersion: configuredVersion ?? null,
		versionDrift: configuredVersion ? hasVersionDrift(containers, configuredVersion) : null,
		gitSha: build.gitSha,
		buildDate: build.buildDate,
		containers: containers.length > 0 ? containers : raw,
		// The update verdict outlives the web container that asked for it (and
		// this container, which the rollout replaces last): the browser reads it
		// here once the new web app answers.
		lastRollout: readLastRollout(),
		rolloutInProgress: rolloutInProgress(),
	});
}

async function handleConfigureIp(req: IncomingMessage, res: ServerResponse) {
	if (!requireAuth(req, res)) return;

	// Rate limit: max 5 IP config requests per minute
	if (isRateLimited('configure-ip', 5, 60_000)) {
		return json(res, 429, { error: 'Too many configure-ip requests.' });
	}

	const body = await readJsonBody(
		req,
		res,
		parserDecoder(readConfigureIpBody, 'Missing or invalid "ip" or "action" (add|remove)')
	);
	if (!body) return;
	const { ip, action } = body;

	// Strict IPv4 validation using Node's built-in net.isIPv4() + octet range check
	if (!isValidIPv4(ip)) {
		return json(res, 400, { error: 'Invalid IPv4 address' });
	}

	const steps: { step: string; ok?: boolean; stdout: string; stderr: string }[] = [];
	const envFile = join(OWLAT_DIR, '.env');
	const INTERFACES_DIR = '/etc/network/interfaces.d';
	const persistFile = join(INTERFACES_DIR, `60-floating-${ip.replace(/\./g, '-')}.cfg`);

	if (action === 'add') {
		// Step 1: Attach IP to network interface
		const addIp = await exec('ip', ['addr', 'add', `${ip}/32`, 'dev', 'eth0'], '/');
		steps.push({ step: 'ip-addr-add', ...addIp });

		// Step 2: Write persistent network config (survives reboots)
		try {
			await mkdir(INTERFACES_DIR, { recursive: true });
			await writeFile(
				persistFile,
				`auto eth0\niface eth0 inet static\n    address ${ip}/32\n`,
				'utf-8'
			);
			steps.push({ step: 'persist-config', stdout: `Wrote ${persistFile}`, stderr: '' });
		} catch (err) {
			steps.push({ step: 'persist-config', stdout: '', stderr: errorMessage(err) });
		}

		// Step 3: Append IP to IP_POOLS_CAMPAIGN in .env
		try {
			const envContent = await readFile(envFile, 'utf-8');
			const updated = rewriteEnvLines(envContent, (line) => {
				if (line.startsWith('IP_POOLS_CAMPAIGN=')) {
					const current = line.split('=')[1] || '';
					const ips = current.split(',').filter(Boolean);
					if (!ips.includes(ip)) ips.push(ip);
					return `IP_POOLS_CAMPAIGN=${ips.join(',')}`;
				}
				return line;
			});
			await writeOwnerOnlyFile(envFile, updated);
			steps.push({ step: 'update-env', stdout: `Added ${ip} to IP_POOLS_CAMPAIGN`, stderr: '' });
		} catch (err) {
			steps.push({ step: 'update-env', stdout: '', stderr: errorMessage(err) });
		}
	} else {
		// Remove action
		// Step 1: Remove IP from network interface
		const delIp = await exec('ip', ['addr', 'del', `${ip}/32`, 'dev', 'eth0'], '/');
		steps.push({ step: 'ip-addr-del', ...delIp });

		// Step 2: Remove persistent config
		try {
			await rm(persistFile, { force: true });
			steps.push({ step: 'remove-persist-config', stdout: `Removed ${persistFile}`, stderr: '' });
		} catch (err) {
			steps.push({ step: 'remove-persist-config', stdout: '', stderr: errorMessage(err) });
		}

		// Step 3: Remove IP from IP_POOLS_CAMPAIGN in .env
		try {
			const envContent = await readFile(envFile, 'utf-8');
			const updated = rewriteEnvLines(envContent, (line) => {
				if (line.startsWith('IP_POOLS_CAMPAIGN=')) {
					const current = line.split('=')[1] || '';
					const ips = current.split(',').filter((i) => i && i !== ip);
					return `IP_POOLS_CAMPAIGN=${ips.join(',')}`;
				}
				return line;
			});
			await writeOwnerOnlyFile(envFile, updated);
			steps.push({
				step: 'update-env',
				stdout: `Removed ${ip} from IP_POOLS_CAMPAIGN`,
				stderr: '',
			});
		} catch (err) {
			steps.push({ step: 'update-env', stdout: '', stderr: errorMessage(err) });
		}
	}

	// Step 4: recreate the MTA so it boots with the new pool. It reads
	// IP_POOLS_CAMPAIGN once at start from its compose-interpolated env, and
	// `docker compose restart` keeps a container's old env, so a restart would
	// silently drop the pool change. `up -d` recreates it because its resolved
	// config changed. Judged by `.ok`, never by stderr, like the other applies.
	const apply = await exec('docker', [...(await composeArgv()), 'up', '-d', 'mta'], OWLAT_DIR);
	steps.push({ step: 'apply-mta', ...apply });
	if (!apply.ok) {
		const recovery = await recoverStackAfterFailedUp(['mta']);
		steps.push(recovery);
		console.error('[configure-ip] `up -d mta` failed:', apply.stderr);
		return json(res, 500, {
			error:
				'docker compose up -d mta failed — .env has the new pool, but the MTA is not ' +
				'running with it yet.',
			action,
			ip,
			steps,
		});
	}

	json(res, 200, { success: true, action, ip, steps });
}

/**
 * P3.3 handler: apply rotated secrets to /opt/owlat/.env and recreate
 * containers. Authenticated by the CURRENT (pre-rotation) instance
 * secret; after this handler succeeds the process will restart and
 * INSTANCE_SECRET will reload to the new value. Future requests must
 * use the new secret.
 */
async function handleRotateEnv(req: IncomingMessage, res: ServerResponse) {
	if (!requireAuth(req, res)) return;

	// Rate limit: at most 1 rotation per minute. Tighter than /update
	// because rotation has real risk of locking the VPS out of its own
	// control plane if bugs hit mid-flight.
	if (isRateLimited('rotate-env', 1, 60_000)) {
		return json(res, 429, { error: 'Rotation rate-limited; try again shortly' });
	}

	const body = await readJsonBody(req, res, parserDecoder(asRecord, '$: expected object'));
	if (!body) return;

	// Require ALL fields — partial rotation is a footgun.
	const fields = [
		'instanceSecret',
		'convexAdminKey',
		'mtaApiKey',
		'mtaWebhookSecret',
		'redisPassword',
	] as const;
	const secrets = {} as Record<(typeof fields)[number], string>;
	for (const f of fields) {
		const val = body[f];
		if (typeof val !== 'string' || val.length < 16 || val.length > 256) {
			return json(res, 400, { error: `Missing/invalid field: ${f}` });
		}
		// Defence: reject values that could break .env format (CR/LF/NUL injection).
		// oxlint-disable-next-line no-control-regex -- intentional: the NUL byte is exactly what we reject
		if (/[\r\n\x00]/.test(val)) {
			return json(res, 400, { error: `Field contains illegal character: ${f}` });
		}
		secrets[f] = val;
	}

	const envFile = join(OWLAT_DIR, '.env');
	let envContent: string;
	try {
		envContent = await readFile(envFile, 'utf-8');
	} catch (err) {
		return json(res, 500, { error: `Cannot read .env: ${errorMessage(err)}` });
	}

	// Map of env var → new value. This five-key allowlist is a security property
	// of the secret-rotation primitive — /apply-profiles has its own single-key
	// list; neither may grow the other's.
	const updates: Record<string, string> = {
		INSTANCE_SECRET: secrets.instanceSecret,
		CONVEX_ADMIN_KEY: secrets.convexAdminKey,
		MTA_API_KEY: secrets.mtaApiKey,
		MTA_WEBHOOK_SECRET: secrets.mtaWebhookSecret,
		REDIS_PASSWORD: secrets.redisPassword,
	};

	// Hardened line-by-line rewrite — preserves comments + ordering; keys absent
	// from .env stay absent (rotation never introduces new lines).
	const rewrite = applyEnvUpdates(envContent, updates, Object.keys(updates));
	if (!rewrite.ok) {
		return json(res, 400, { error: rewrite.reason });
	}

	try {
		await writeOwnerOnlyFile(envFile, rewrite.content);
	} catch (err) {
		return json(res, 500, { error: `Cannot write .env: ${errorMessage(err)}` });
	}

	// Force-recreate to pick up new env vars. `up -d` alone doesn't
	// rebuild containers whose env changed — we need --force-recreate. Naming
	// the services excludes the updater and the socket proxy: a force-recreate
	// of THOSE stops this very process (and its Docker transport) partway down
	// the list, leaving the rest of the stack on the old secret.
	const plan = await servicesToRecreate();
	if (plan.error) {
		return json(res, 500, { error: 'Container recreate failed', stderr: plan.error });
	}

	const recreate = await exec(
		'docker',
		[...(await composeArgv()), 'up', '-d', '--force-recreate', ...plan.services],
		OWLAT_DIR
	);

	// `.ok` (a non-zero exit), never a grep of stderr — the mistake `exec` was
	// rewritten to make impossible, and still made here. Compose writes its
	// progress to stderr on SUCCESS, and the failure that matters most on this
	// path ("Cannot connect to the Docker daemon at tcp://docker-socket-proxy")
	// contains no "error" at all: a rotation that recreated nothing reported
	// success, with every container still holding the old secret.
	if (!recreate.ok) {
		// The containers hold the OLD secret and may be stopped; .env already
		// holds the new one. Start them back up before answering.
		const recovery = await recoverStackAfterFailedUp(plan.services);
		console.error('[rotate-env] recreate failed:', recreate.stderr);
		return json(res, 500, {
			error: recovery.ok
				? 'Container recreate failed — the stack was restarted and is serving again, ' +
					'but the rotated secret may not have reached every container.'
				: `Container recreate failed and the stack is not fully running. ${recovery.stderr}`,
			stderr: recreate.stderr,
			recovery,
		});
	}

	// The updater must come back on the rotated secret too — through a helper,
	// for the same reason it is excluded above.
	const selfUpdate = await scheduleUpdaterRecreateSafely();

	json(res, 200, { success: true, step: 'rotate-env', selfUpdate });
}

type RolloutHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const ROLLOUTS = new Map<string, { kind: RolloutKind; handle: RolloutHandler }>([
	['/update', { kind: 'update', handle: handleUpdate }],
	['/apply-profiles', { kind: 'apply-profiles', handle: handleApplyProfiles }],
	['/apply-env', { kind: 'apply-env', handle: handleApplyEnv }],
	['/rotate-env', { kind: 'rotate-env', handle: handleRotateEnv }],
	['/configure-ip', { kind: 'configure-ip', handle: handleConfigureIp }],
	['/rollback', { kind: 'rollback', handle: handleRollback }],
]);

/**
 * The HTTP routing listener, exported separately from the listening socket so
 * tests can mount it on an ephemeral server (index.ts owns the real listen).
 */
export function buildRequestListener(options: { metrics?: MetricsSource } = {}) {
	const { metrics } = options;
	return async (req: IncomingMessage, res: ServerResponse) => {
		// Only the path and query are read; the base just makes the URL absolute.
		const url = new URL(req.url || '/', 'http://localhost');

		// Liveness for the container healthcheck. Unauthenticated because Docker
		// runs the probe without the instance secret, so it answers nothing but
		// that the listener is serving: /health requires the secret, is rate
		// limited and lists containers through the Docker API on every call.
		if (req.method === 'GET' && url.pathname === '/livez') {
			json(res, 200, { status: 'ok' });
			return;
		}

		// Process metrics, unauthenticated like /livez and the MTA's /metrics:
		// compose does not publish this port, and the registry holds process
		// counters only. It never touches Docker or the install directory.
		if (metrics && req.method === 'GET' && url.pathname === '/metrics') {
			const body = await metrics.metrics();
			res.writeHead(200, { 'Content-Type': metrics.contentType });
			res.end(body);
			return;
		}

		// The state-changing endpoints run as critical sections: each writes
		// host files and only then reconciles the running containers, so a
		// SIGTERM landing between those two halves is what leaves the host's
		// configuration and its running state describing different deployments.
		// All of them recreate containers and rewrite `.env`, so they
		// also take the rollout lock: one cannot run `up` (or rewrite `.env`)
		// while another is still recreating or waiting for readiness.
		const rollout = req.method === 'POST' ? ROLLOUTS.get(url.pathname) : undefined;
		if (rollout) {
			// Authenticated before the lock, so a 409 tells nobody anonymous
			// that a rollout is in flight.
			if (!requireAuth(req, res)) return;
			//
			// A rollout that handed the updater's own replacement to a helper
			// releases it only once its answer is written: the helper stops this
			// process, and stopping it on a timer could cut off the answer.
			await critical(() =>
				exclusively(rollout.kind, res, async () => {
					// Checked before any of the handler's work, and whatever `.env`
					// says about snapshots: only a rollback may run over one that
					// stopped partway.
					const unfinished = rollout.kind === 'rollback' ? null : unfinishedRollback();
					if (unfinished) {
						json(res, 409, { error: unfinished, steps: [] });
						return;
					}
					try {
						await rollout.handle(req, res);
					} finally {
						releaseUpdaterReplacement();
					}
				})
			);
		} else if (req.method === 'POST' && url.pathname === '/port-checks') {
			await handlePortChecks(req, res);
		} else if (req.method === 'GET' && url.pathname === '/profile-state') {
			await handleProfileState(req, res);
		} else if (req.method === 'GET' && url.pathname === '/health') {
			await handleHealth(req, res);
		} else if (req.method === 'GET' && url.pathname === '/snapshot') {
			if (requireAuth(req, res)) handleSnapshotInfo(res);
		} else {
			json(res, 404, { error: 'Not found' });
		}
	};
}
