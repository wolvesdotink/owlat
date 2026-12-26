/**
 * The convex-deploy image is the one step every update path runs (the in-app
 * updater, `owlat upgrade`, the manual path in the maintenance docs). Its
 * command deploys the functions and then sets OWLAT_VERSION on the deployment,
 * because Convex functions read the version from the deployment's environment
 * and otherwise only setup writes it.
 *
 * These cases run the REAL docker/convex-deploy.sh under `sh` with a stub
 * `convex` on PATH that logs each call and exits with the code the case asks
 * for. A stub `sleep` logs its argument and returns at once.
 */

import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../docker/convex-deploy.sh', import.meta.url));
const DOCKERFILE = fileURLToPath(new URL('../../docker/convex-deploy.Dockerfile', import.meta.url));
const roots: string[] = [];

afterAll(async () => {
	await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

interface RunOptions {
	version?: string;
	deployExit?: number;
	envSetExit?: number;
	/** What a failing deploy prints to stderr. */
	deployError?: string;
	/** What the deploys after the first print instead. */
	laterDeployError?: string;
	/** How many deploys fail before one succeeds; all of them by default. */
	failures?: number;
	/** Kill the shell around each deploy, so no exit code is recorded. */
	isShellKilled?: boolean;
}

/** The CLI's output for a push whose modules did not load in time. */
const LOADING_TIMEOUT = [
	'✖ Error: Unable to start push to http://convex:3210',
	'✖ Error fetching POST  http://convex:3210/api/deploy2/start_push 400 Bad Request: InvalidModules: Hit an error while pushing:',
	'Loading the pushed modules encountered the following',
	'    error:',
	'Function execution timed out (maximum duration: 4s)',
].join('\n');

async function runDeploy(options: RunOptions = {}) {
	const root = await mkdtemp(join(tmpdir(), 'owlat-convex-deploy-'));
	roots.push(root);
	const stubDir = join(root, 'stub-bin');
	const log = join(root, 'calls.log');
	await mkdir(stubDir, { recursive: true });
	await writeFile(
		join(stubDir, 'convex'),
		[
			'#!/bin/sh',
			'echo "$*" >> "$STUB_LOG"',
			'case "$1" in',
			'  deploy)',
			'    echo "deploy progress"',
			'    [ "$DEPLOY_EXIT" -eq 0 ] && exit 0',
			'    [ "$(grep -c "^deploy" "$STUB_LOG")" -gt "$DEPLOY_FAILURES" ] && exit 0',
			'    [ "$(grep -c "^deploy" "$STUB_LOG")" -gt 1 ] && DEPLOY_ERROR="$LATER_DEPLOY_ERROR"',
			'    printf "%s\\n" "$DEPLOY_ERROR" >&2',
			'    [ -n "$KILL_SHELL" ] && kill -9 "$PPID"',
			'    exit "$DEPLOY_EXIT" ;;',
			'  env) exit "$ENV_SET_EXIT" ;;',
			'esac',
			'exit 64',
		].join('\n') + '\n'
	);
	await chmod(join(stubDir, 'convex'), 0o755);
	await writeFile(join(stubDir, 'sleep'), '#!/bin/sh\necho "sleep $*" >> "$STUB_LOG"\n');
	await chmod(join(stubDir, 'sleep'), 0o755);

	const env: Record<string, string> = {
		PATH: `${stubDir}:${process.env['PATH'] ?? ''}`,
		CONVEX_SELF_HOSTED_URL: 'http://convex:3210',
		CONVEX_SELF_HOSTED_ADMIN_KEY: 'convex-self-hosted|0123456789abcdef',
		DEPLOY_EXIT: String(options.deployExit ?? 0),
		DEPLOY_ERROR: options.deployError ?? '',
		LATER_DEPLOY_ERROR: options.laterDeployError ?? options.deployError ?? '',
		KILL_SHELL: options.isShellKilled ? '1' : '',
		DEPLOY_FAILURES: String(options.failures ?? 99),
		TMPDIR: root,
		ENV_SET_EXIT: String(options.envSetExit ?? 0),
		STUB_LOG: log,
	};
	if (options.version !== undefined) env['OWLAT_VERSION'] = options.version;

	const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
		execFile('sh', [SCRIPT], { env }, (error, stdout, stderr) => {
			// -1: the script itself was killed or could not start.
			const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
			resolve({ code, stdout, stderr });
		});
	});
	const calls = (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean);
	return { ...result, calls };
}

const DEPLOY_CALL =
	'deploy --codegen disable --url http://convex:3210 --admin-key convex-self-hosted|0123456789abcdef';

describe('docker/convex-deploy.sh', () => {
	it('deploys the functions, then sets OWLAT_VERSION on the deployment to the image version', async () => {
		const run = await runDeploy({ version: '0.6.9' });

		expect(run.code).toBe(0);
		expect(run.calls).toEqual([DEPLOY_CALL, 'env set -- OWLAT_VERSION 0.6.9']);
		expect(run.stdout).toContain('OWLAT_VERSION set to 0.6.9 on the deployment');
	});

	it('never claims the new version when the deploy fails, and fails with its exit code', async () => {
		const run = await runDeploy({ version: '0.6.9', deployExit: 3 });

		expect(run.code).toBe(3);
		expect(run.calls).toEqual([DEPLOY_CALL]);
	});

	it('repeats a push that Convex refused because its modules did not load in time', async () => {
		const run = await runDeploy({
			version: '0.6.9',
			deployExit: 1,
			deployError: LOADING_TIMEOUT,
			failures: 1,
		});

		expect(run.code).toBe(0);
		expect(run.calls).toEqual([
			DEPLOY_CALL,
			'sleep 15',
			DEPLOY_CALL,
			'env set -- OWLAT_VERSION 0.6.9',
		]);
		expect(run.stderr).toContain(LOADING_TIMEOUT);
	});

	it('gives up after the third refusal, with the exit code of the deploy', async () => {
		const run = await runDeploy({
			version: '0.6.9',
			deployExit: 3,
			deployError: LOADING_TIMEOUT,
		});

		expect(run.code).toBe(3);
		expect(run.calls).toEqual([DEPLOY_CALL, 'sleep 15', DEPLOY_CALL, 'sleep 30', DEPLOY_CALL]);
	});

	it('does not repeat a second attempt that failed for another reason', async () => {
		const run = await runDeploy({
			version: '0.6.9',
			deployExit: 3,
			deployError: LOADING_TIMEOUT,
			laterDeployError: 'Unable to finish push',
		});

		expect(run.code).toBe(3);
		expect(run.calls).toEqual([DEPLOY_CALL, 'sleep 15', DEPLOY_CALL]);
	});

	it('fails when a deploy ends without an exit code', async () => {
		const run = await runDeploy({ version: '0.6.9', deployExit: 3, isShellKilled: true });

		expect(run.code).toBe(1);
		expect(run.calls).toEqual([DEPLOY_CALL]);
	});

	it.each([
		['a module that throws while loading', LOADING_TIMEOUT.replace(/Function execution.*/, 'boom')],
		[
			'a timeout after the push started',
			LOADING_TIMEOUT.replace('Unable to start push', 'Unable to finish push'),
		],
		['a timeout of another kind', LOADING_TIMEOUT.replace('InvalidModules', 'OtherError')],
	])('does not repeat %s', async (_name, deployError) => {
		const run = await runDeploy({ version: '0.6.9', deployExit: 3, deployError });

		expect(run.code).toBe(3);
		expect(run.calls).toEqual([DEPLOY_CALL]);
		expect(run.stderr).toContain(deployError);
	});

	it('keeps the output streams of the deploy apart', async () => {
		const run = await runDeploy({ version: '0.6.9', deployExit: 3, deployError: 'refused' });

		expect(run.stdout).toContain('deploy progress');
		expect(run.stdout).not.toContain('refused');
		expect(run.stderr).toContain('refused');
	});

	it('still succeeds when only setting the version fails, and says how to retry', async () => {
		const run = await runDeploy({ version: '0.6.9', envSetExit: 1 });

		expect(run.code).toBe(0);
		expect(run.calls).toEqual([DEPLOY_CALL, 'env set -- OWLAT_VERSION 0.6.9']);
		expect(run.stderr).toContain('setting OWLAT_VERSION=0.6.9 on the deployment failed');
		expect(run.stderr).toContain('docker compose --profile deploy run --rm convex-deploy');
	});

	it('leaves the deployment version alone when the image carries none', async () => {
		const run = await runDeploy({ version: '' });

		expect(run.code).toBe(0);
		expect(run.calls).toEqual([DEPLOY_CALL]);
		expect(run.stderr).toContain('carries no OWLAT_VERSION');
	});
});

describe('docker/convex-deploy.Dockerfile', () => {
	const dockerfile = readFileSync(DOCKERFILE, 'utf8');
	const finalStage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));

	it('runs the script as the image command', () => {
		expect(finalStage).toContain(
			'COPY --chmod=755 docker/convex-deploy.sh /usr/local/bin/owlat-convex-deploy'
		);
		const cmds = finalStage.split('\n').filter((line) => line.startsWith('CMD '));
		expect(cmds).toEqual(['CMD ["owlat-convex-deploy"]']);
	});

	it('bakes the release version into the environment the script reads', () => {
		expect(finalStage).toMatch(/^ARG OWLAT_VERSION=/m);
		expect(finalStage).toMatch(/^ENV OWLAT_VERSION=\$\{OWLAT_VERSION\}/m);
	});
});
