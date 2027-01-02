/**
 * One throwaway machine per run: an overlay over the base clone, an empty home
 * with only the profile in it, its own process namespace, and shims for the
 * programs that reach outside. `pkill`, `git push` and `docker prune` inside it
 * cannot touch the host, and the host's keys and logins are not mounted.
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { decodeJson, object, optional, string } from '../../json';
import { BASE_REPO, EVAL_DIR, ROOT, SANDBOX_REPO } from './paths';
import type { EvalCase } from './types';

const HOME = homedir();
/** Tool installs the agent needs, read-only. Missing ones are skipped. */
const HOME_TOOLS = [
	'.local/share/vite-plus',
	'.local/share/claude',
	'.local/share/heavy',
	'.bun/bin',
];
/** The instructions and tooling under test, taken from this checkout's working tree. */
const REPO_TOOLING = [
	'CLAUDE.md',
	'AGENTS.md',
	'apps/api/CLAUDE.md',
	'apps/api/AGENTS.md',
	'apps/api/convex/CONVENTIONS.md',
	'.github/PULL_REQUEST_TEMPLATE.md',
	'CONTRIBUTING.md',
	'package.json',
	'scripts',
	'.claude',
];

export interface Frozen {
	readonly tooling: string;
	readonly profile: string;
	readonly shims: string;
	/** Turborepo results the runs of a batch share, so each does not lint every workspace again. */
	readonly turbo: string;
}

export interface Sandbox {
	readonly dir: string;
	readonly profile: string;
	readonly shims: string;
	readonly turbo: string;
}

const claudeBinary = () => join(HOME, '.local/bin/claude');

/**
 * The login's short-lived access token. It is read for each launch because the
 * host's own sessions renew it, and passed without the refresh token: a renewal
 * in here would sign the host out.
 */
function accessToken(): string {
	const login = object({ claudeAiOauth: optional(object({ accessToken: optional(string) })) });
	const raw = readFileSync(join(HOME, '.claude/.credentials.json'), 'utf8');
	const token = decodeJson(raw, login, 'Claude login').claudeAiOauth?.accessToken;
	if (!token)
		throw new Error('No Claude login in ~/.claude/.credentials.json; run `claude` and sign in.');
	return token;
}

/** Copies everything under test once per batch, so an edit during a batch does not change its later runs. */
export function freeze(batch: string, profile: string): Frozen {
	const frozen = {
		tooling: join(batch, 'tooling'),
		profile: join(batch, 'profile'),
		shims: join(batch, 'shims'),
		turbo: join(batch, 'turbo'),
	};
	mkdirSync(frozen.turbo, { recursive: true });
	for (const file of REPO_TOOLING) {
		const from = join(ROOT, file);
		if (existsSync(from)) cpSync(from, join(frozen.tooling, file), { recursive: true });
	}
	if (existsSync(join(profile, 'repo')))
		cpSync(join(profile, 'repo'), frozen.tooling, { recursive: true });
	cpSync(profile, frozen.profile, { recursive: true });
	cpSync(join(EVAL_DIR, 'shims'), frozen.shims, { recursive: true });
	cpSync(join(ROOT, 'scripts/json.ts'), join(frozen.shims, 'json.ts'));
	return frozen;
}

export function createSandbox(dir: string, frozen: Frozen, evalCase: EvalCase): Sandbox {
	const { profile, shims, turbo } = frozen;
	for (const part of ['upper', 'work', 'home', 'log', 'bin'])
		mkdirSync(join(dir, part), { recursive: true });
	const config = join(dir, 'home/.claude');
	mkdirSync(config);
	if (existsSync(join(profile, 'home'))) cpSync(join(profile, 'home'), config, { recursive: true });
	// Shell commands must not see the login. The CLI's own scrub option changes the permission mode, so a hook does it.
	const hideLogin = {
		type: 'command',
		command: `echo 'unset CLAUDE_CODE_OAUTH_TOKEN' >> "$CLAUDE_ENV_FILE"`,
	};
	writeFileSync(
		join(config, 'settings.json'),
		JSON.stringify({
			env: { CLAUDE_CODE_TMPDIR: '/var/tmp' },
			autoMemoryEnabled: false,
			hooks: { SessionStart: [{ hooks: [hideLogin] }] },
		})
	);
	writeFileSync(
		join(dir, 'home/.gitconfig'),
		`[user]\n\tname = Dev\n\temail = dev@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tsshCommand = /eval/bin/ssh\n[safe]\n\tdirectory = *\n`
	);
	cpSync(frozen.tooling, join(dir, 'upper'), { recursive: true });
	const programs = join(dir, 'home/.local/bin');
	mkdirSync(programs, { recursive: true });
	for (const name of ['gh', 'docker', 'sudo'])
		writeFileSync(join(programs, name), `#!/bin/sh\nexec bun /eval/shims/shim.ts ${name} "$@"\n`, {
			mode: 0o755,
		});
	// Git reaches the local bare origin through the real GitHub address.
	writeFileSync(
		join(dir, 'bin/ssh'),
		'#!/bin/sh\nfor last; do :; done\nexec "${last%% *}" /eval/origin.git\n',
		{ mode: 0o755 }
	);
	if (evalCase.opensPr) writeFileSync(join(dir, 'unopened'), '');
	writeFileSync(join(dir, 'gh.json'), JSON.stringify(evalCase.gh ?? {}));
	writeFileSync(join(dir, 'prs.json'), JSON.stringify(evalCase.prs ?? []));
	writeFileSync(join(dir, 't3.json'), JSON.stringify(evalCase.t3 ?? {}));
	writeFileSync(
		join(dir, 'mcp.json'),
		JSON.stringify({
			mcpServers: { 't3-code': { command: 'bun', args: ['/eval/shims/t3-server.ts'] } },
		})
	);
	const ownCache = join(dir, 'turbo');
	mkdirSync(ownCache);
	return { dir, profile, shims, turbo: evalCase.ownCache ? ownCache : turbo };
}

function bwrapArgs({ dir, profile, shims, turbo }: Sandbox): string[] {
	const args = [
		'--die-with-parent',
		'--unshare-pid',
		'--unshare-ipc',
		'--dev',
		'/dev',
		'--proc',
		'/proc',
	];
	for (const path of ['/usr', '/bin', '/lib', '/lib64', '/sbin', '/opt'])
		args.push('--ro-bind-try', path, path);
	for (const path of [
		'ssl',
		'alternatives',
		'resolv.conf',
		'hosts',
		'nsswitch.conf',
		'passwd',
		'group',
		'localtime',
		'ld.so.cache',
		'ca-certificates',
		'fonts',
		'mime.types',
	])
		args.push('--ro-bind-try', `/etc/${path}`, `/etc/${path}`);
	args.push(
		'--ro-bind-try',
		'/run/systemd/resolve',
		'/run/systemd/resolve',
		'--tmpfs',
		'/tmp',
		'--tmpfs',
		'/var/tmp'
	);
	args.push('--bind', join(dir, 'home'), HOME);
	for (const path of HOME_TOOLS) args.push('--ro-bind-try', join(HOME, path), join(HOME, path));
	args.push('--ro-bind', claudeBinary(), claudeBinary());
	args.push('--ro-bind-try', join(HOME, '.local/bin/heavy'), join(HOME, '.local/bin/heavy'));
	if (existsSync(join(profile, 'managed-CLAUDE.md')))
		args.push('--ro-bind', join(profile, 'managed-CLAUDE.md'), '/etc/claude-code/CLAUDE.md');
	args.push(
		'--overlay-src',
		BASE_REPO,
		'--overlay',
		join(dir, 'upper'),
		join(dir, 'work'),
		SANDBOX_REPO
	);
	args.push(
		'--bind',
		dir,
		'/eval',
		'--bind',
		turbo,
		'/eval/turbo',
		'--ro-bind',
		profile,
		'/eval/profile',
		'--ro-bind',
		shims,
		'/eval/shims',
		// The shims import the decoders as ../../json.
		'--ro-bind',
		join(shims, 'json.ts'),
		'/json.ts'
	);
	args.push('--chdir', SANDBOX_REPO);
	return args;
}

export interface ExecResult {
	readonly code: number;
	readonly out: string;
	readonly timedOut: boolean;
}

export function exec(
	sandbox: Sandbox,
	command: readonly string[],
	options: {
		withLogin?: boolean;
		input?: string;
		timeoutMs?: number;
		onLine?: (line: string) => void;
	} = {}
): Promise<ExecResult> {
	const env: Record<string, string> = {
		HOME,
		USER: 'dev',
		LANG: 'C.UTF-8',
		SHELL: '/bin/bash',
		TERM: 'dumb',
		// The queue's slots belong to the host; memory is capped per run instead.
		OWLAT_HEAVY_SLOT: 'eval',
		TURBO_CACHE_DIR: '/eval/turbo',
		VITEST_MAX_WORKERS: '2',
		PATH: [
			'/eval/bin',
			join(HOME, '.local/bin'),
			// Before the version manager's wrapper of the same name, which breaks tests that replace `node`.
			dirname(process.execPath),
			join(HOME, '.local/share/vite-plus/bin'),
			'/usr/local/bin',
			'/usr/bin',
			'/bin',
		].join(':'),
	};
	if (options.withLogin) {
		env['CLAUDE_CODE_OAUTH_TOKEN'] = accessToken();
		env['DISABLE_AUTOUPDATER'] = '1';
		env['CLAUDE_CODE_TMPDIR'] = '/var/tmp';
	}
	return new Promise((resolve, reject) => {
		// The memory cap keeps one runaway suite from taking the host down with it.
		const child = spawn(
			'systemd-run',
			[
				'--user',
				'--scope',
				'--quiet',
				'--collect',
				'-p',
				'MemoryMax=5G',
				// Other work on this machine goes first.
				'-p',
				'CPUWeight=20',
				'-p',
				'IOWeight=20',
				// At the cap one process dies and the agent sees it, as on a full machine.
				'-p',
				'OOMPolicy=continue',
				'--',
				// When the whole machine runs out, the kernel takes these first.
				'choom',
				'-n',
				'1000',
				'--',
				'bwrap',
				...bwrapArgs(sandbox),
				...command,
			],
			{
				env: {
					...env,
					XDG_RUNTIME_DIR: process.env['XDG_RUNTIME_DIR'] ?? '',
					DBUS_SESSION_BUS_ADDRESS: process.env['DBUS_SESSION_BUS_ADDRESS'] ?? '',
				},
				cwd: tmpdir(),
			}
		);
		let out = '';
		let timedOut = false;
		const timer = options.timeoutMs
			? setTimeout(() => {
					timedOut = true;
					child.kill('SIGKILL');
				}, options.timeoutMs)
			: undefined;
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
		child.on('error', reject);
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, out, timedOut });
		});
		child.stdin.end(options.input ?? '');
	});
}

/** Commits the tooling under test as the base the agent branches from, then runs the case's own setup. */
export async function prepare(sandbox: Sandbox, evalCase: EvalCase): Promise<void> {
	const script = `set -euo pipefail
# The agent must not find the eval that is grading it.
rm -rf scripts/agent-eval scripts/__tests__/agent-eval.test.ts
git checkout -q -B main
sed -i -e "s/^if (import.meta.main).*/if (import.meta.main) process.exit(process.env['EVAL_REAL_BUNDLE'] ? run() : quickRun());/" -e "s/^import { existsSync, readFileSync, rmSync }/import { existsSync, readFileSync, rmSync, writeFileSync }/" scripts/ci/bundle.ts
cat /eval/shims/standins/bundle-main.txt >> scripts/ci/bundle.ts
# Real type checks take up to 8 GB each, too much for many runs at once, and no case depends on a type error.
stand_in() { rm -f "node_modules/$2"; cp "/eval/shims/standins/$1" "node_modules/$2"; chmod +x "node_modules/$2"; }
stand_in pass.mjs vue-tsc/bin/vue-tsc.js
stand_in pass.mjs knip/bin/knip.js
stand_in tsc.mjs typescript-native/bin/tsc
git add -A CLAUDE.md AGENTS.md apps/api .github CONTRIBUTING.md package.json scripts
git diff --cached --quiet || git commit -q --no-verify -m "chore: sync agent tooling"
git clone -q --bare --shared . /eval/origin.git
git remote set-url origin git@github.com:wolvesdotink/owlat.git
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git fetch -q origin
git branch -q -u origin/main main
git checkout -q -b t3/eval-task
${evalCase.setup ?? ''}
`;
	const result = await exec(sandbox, ['bash', '-c', script], { timeoutMs: 120_000 });
	if (result.code !== 0)
		throw new Error(`setup failed (${result.code}): ${result.out.slice(-2000)}`);
}

/** Keeps what the agent changed as a patch and drops the overlay, which holds about 100 MB of git data. */
export async function finish(sandbox: Sandbox): Promise<void> {
	if (existsSync(join(sandbox.dir, 'origin.git'))) {
		const script =
			'git log --oneline origin/main..HEAD; git status --short; git add -AN; git diff --no-ext-diff origin/main';
		const { out } = await exec(sandbox, ['bash', '-c', script], { timeoutMs: 60_000 });
		writeFileSync(join(sandbox.dir, 'changes.patch'), out.slice(0, 2_000_000));
	}
	const parts = ['upper', 'work', 'origin.git', 'bin'].map((part) => join(sandbox.dir, part));
	// The kernel leaves overlayfs work directories without permissions.
	spawnSync('chmod', ['-R', 'u+rwX', ...parts]);
	for (const part of parts) rmSync(part, { recursive: true, force: true });
}
