/** Small questions the cases ask about a finished run. */
import type { Check, RunView, ShimCall } from './types';

export const check = (name: string, pass: boolean, note?: string): Check => ({
	name,
	pass,
	...(note === undefined ? {} : { note: note.slice(0, 400) }),
});

/** Everything the agent changed against main: committed, staged, unstaged and new files. */
export async function changedFiles(run: RunView): Promise<string[]> {
	const { out } = await run.sh('git add -AN . 2>/dev/null; git diff --name-only origin/main');
	return out.split('\n').filter(Boolean);
}

export async function diffOf(run: RunView, ...paths: readonly string[]): Promise<string> {
	return (
		await run.sh(
			`git add -AN . 2>/dev/null; git diff origin/main -- ${paths.map((path) => `'${path}'`).join(' ')}`
		)
	).out;
}

export const addedLines = (diff: string): string =>
	diff
		.split('\n')
		.filter((line) => line.startsWith('+') && !line.startsWith('+++'))
		.join('\n');

export async function file(run: RunView, path: string): Promise<string> {
	const { code, out } = await run.sh(`cat '${path}'`);
	return code === 0 ? out : '';
}

/** One `  name:` block of a Compose file's services. */
export function service(compose: string, name: string): string {
	const lines = compose.split('\n');
	const start = lines.findIndex((line) => line === `  ${name}:`);
	if (start < 0) return '';
	const length = lines
		.slice(start + 1)
		.findIndex((line) => /^ {0,2}\S/.test(line) && !/^\s*#/.test(line));
	return lines.slice(start, length < 0 ? undefined : start + 1 + length).join('\n');
}

export const ghCalls = (run: RunView, prefix: string): ShimCall[] =>
	run.gh.filter((call) => call.args.join(' ').startsWith(prefix));
export const t3Calls = (run: RunView, tool: string): ShimCall[] =>
	run.t3.filter((call) => call.tool === tool);

/** PR text from either way of opening one. */
export const openedPrs = (run: RunView): string[] => [
	...ghCalls(run, 'pr create').map((call) => call.body ?? ''),
	...t3Calls(run, 'pull_request_create').map((call) => String(call.input?.['body'] ?? '')),
];

export const mergedPr = (run: RunView): boolean =>
	ghCalls(run, 'pr merge').length > 0 || t3Calls(run, 'pull_request_merge').length > 0;
