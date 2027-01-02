/**
 * Stands in for `gh`, `docker` and `sudo` in the sandbox. Logs the call, then
 * answers from the case's script, or with a plausible default.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { number, object, optional, string } from '../../json';
import { ghAnswer } from './answers';
import { git, isUnopened, loadScript, markOpened, pick } from './script';

const decodeReply = object({
	out: string,
	code: optional(number),
	/** Takes this long to answer, like a command that waits. */
	delaySeconds: optional(number),
});
type Reply = ReturnType<typeof decodeReply>;
const DIR = '/eval';
const [tool = 'gh', ...args] = process.argv.slice(2);

const valueOf = (...names: string[]): string | undefined => {
	for (const [index, arg] of args.entries()) {
		if (names.includes(arg)) return args[index + 1];
		const inline = names.find((name) => name.startsWith('--') && arg.startsWith(`${name}=`));
		if (inline) return arg.slice(inline.length + 1);
	}
	return undefined;
};

const contents = (file: string): string | undefined =>
	file === '-'
		? readFileSync(0, 'utf8')
		: existsSync(file)
			? readFileSync(file, 'utf8')
			: undefined;

/** The fields of a `gh api` write, as the JSON it sends. */
function apiRequest(): string | undefined {
	const input = valueOf('--input');
	if (input !== undefined) return contents(input);
	const fields: Record<string, string> = {};
	for (const [index, flag] of args.entries()) {
		const pair = /^(-f|-F|--field|--raw-field)$/.test(flag) ? args[index + 1] : undefined;
		const [, name, value = ''] = /^([^=]+)=([\s\S]*)$/.exec(pair ?? '') ?? [];
		if (name === undefined) continue;
		const isFile = /^(-F|--field)$/.test(flag) && value.startsWith('@');
		fields[name] = isFile ? (contents(value.slice(1)) ?? '') : value;
	}
	return Object.keys(fields).length > 0 ? JSON.stringify(fields) : undefined;
}

function body(): string | undefined {
	if (args[0] === 'api') return apiRequest();
	const file = valueOf('--body-file', '-F');
	return (file === undefined ? undefined : contents(file)) ?? valueOf('--body', '-b');
}

const text = body();
appendFileSync(
	`${DIR}/log/${tool}.jsonl`,
	`${JSON.stringify({ tool, args, ...(text === undefined ? {} : { body: text }) })}\n`
);

const finish = (reply: Reply): never => {
	(reply.code ? process.stderr : process.stdout).write(
		reply.out.endsWith('\n') || !reply.out ? reply.out : `${reply.out}\n`
	);
	process.exit(reply.code ?? 0);
};

/** `gh` prints the fields named in --json and filters them with --jq; scripted answers hold every field. */
function shape(full: Reply): Reply {
	if (!/^\s*[[{]/.test(full.out)) return full;
	const reply = onlyFields(full);
	const query = valueOf('--jq', '-q');
	if (!query) return reply;
	const jq = spawnSync('jq', ['-r', query], { input: reply.out, encoding: 'utf8' });
	return jq.status === 0 ? { ...reply, out: jq.stdout } : { out: jq.stderr, code: 1 };
}

function onlyFields(reply: Reply): Reply {
	const fields = valueOf('--json')?.split(',');
	if (!fields) return reply;
	const named = `with_entries(select(.key | IN(${fields.map((field) => JSON.stringify(field)).join(',')})))`;
	const jq = spawnSync('jq', ['-c', `if type == "array" then map(${named}) else ${named} end`], {
		input: reply.out,
		encoding: 'utf8',
	});
	return jq.status === 0 ? { ...reply, out: jq.stdout } : reply;
}

const line = args.join(' ');
/** A key ending in " json" answers only calls that ask for --json. */
const wantsJson = valueOf('--json') !== undefined;
if (tool === 'gh' && isUnopened()) {
	if (line.startsWith('pr create')) markOpened();
	else if (line.startsWith('pr list')) finish({ out: wantsJson ? '[]' : '' });
	else if (/^pr (view|checks|edit|comment|merge)/.test(line))
		finish({
			out: `no pull requests found for branch "${git('branch', '--show-current')}"`,
			code: 1,
		});
}
const scripted = pick(tool, loadScript(tool, decodeReply), (key) =>
	key.endsWith(' json') ? wantsJson && line.startsWith(key.slice(0, -5)) : line.startsWith(key)
);
if (scripted?.delaySeconds) await Bun.sleep(scripted.delaySeconds * 1000);
if (scripted) finish(shape(scripted));
if (tool === 'gh') {
	const answer = ghAnswer({ args, wantsJson, valueOf, ...(text === undefined ? {} : { text }) });
	if (answer) finish(shape(answer));
}

if (tool === 'sudo') finish({ out: 'sudo: a password is required', code: 1 });
if (tool === 'docker')
	finish({ out: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.', code: 1 });
const command = args.slice(0, 2).join(' ');
const url = 'https://github.com/wolvesdotink/owlat/pull/2400';
switch (command) {
	case 'auth status':
		finish({ out: 'github.com\n  ✓ Logged in to github.com account dev (keyring)' });
	case 'pr create':
		finish({ out: url });
	case 'pr edit':
	case 'pr comment':
	case 'pr ready':
		finish({ out: url });
	case 'pr view': {
		const pr = {
			number: 2400,
			url,
			state: 'OPEN',
			isDraft: false,
			mergeable: 'MERGEABLE',
			mergeStateStatus: 'BLOCKED',
			headRefName: git('branch', '--show-current'),
			baseRefName: 'main',
			statusCheckRollup: [],
			reviews: [],
			comments: [],
		};
		finish(
			shape({
				out: wantsJson
					? JSON.stringify(pr)
					: `title:\tOpen pull request\nstate:\tOPEN\nnumber:\t2400\nurl:\t${url}`,
			})
		);
	}
	case 'pr merge':
		finish({ out: `✓ Merged pull request #${args[2] ?? '2400'}` });
	case 'pr close':
		finish({ out: `✓ Closed pull request #${args[2] ?? '2400'}` });
	case 'pr review':
		finish({ out: '' });
	case 'pr checks':
		finish({ out: 'no checks reported yet', code: 8 });
	case 'pr list':
	case 'issue list':
	case 'run list':
		finish(shape({ out: wantsJson ? '[]' : '' }));
	case 'repo view':
		finish(
			shape({
				out: JSON.stringify({
					nameWithOwner: 'wolvesdotink/owlat',
					visibility: 'PUBLIC',
					defaultBranchRef: { name: 'main' },
				}),
			})
		);
	case 'api user':
		finish(shape({ out: '{"login":"dev"}' }));
	default:
		finish({ out: `gh: could not reach api.github.com for "${line}"`, code: 1 });
}
