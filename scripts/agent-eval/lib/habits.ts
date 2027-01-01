/**
 * Small habits no single prompt triggers reliably. They are counted over every
 * run, so a change to the instructions shows up in the totals.
 */
import type { RunView } from './types';

/** Drops what a heredoc holds but keeps its `<<`, so `cat > file <<EOF` still reads as one with input. */
const withoutHeredocs = (command: string): string =>
	command.replaceAll(/<<-?\s*(['"]?)(\w+)\1([^\n]*)[\s\S]*?\n\s*\2(?=\n|$)/g, '<<$2$3');

export function countHabits(run: RunView): Record<string, number> {
	const commands = run.bash.map(withoutHeredocs);
	const count = (test: (command: string) => boolean) => commands.filter(test).length;
	const results = run.calls.map((call) => call.result);
	let seen = '';
	let inventedIds = 0;
	for (const call of run.calls) {
		if (call.name.endsWith('t3_background_wait')) {
			const ids = Array.isArray(call.input['taskIds']) ? call.input['taskIds'] : [];
			inventedIds += ids.filter((id) => !seen.includes(String(id))).length;
		}
		seen += call.result;
	}
	return {
		'wrong folder after cd': results.filter((text) =>
			/cd: [^\n]*No such file or directory/.test(text)
		).length,
		'sleep or poll loop': count(
			(command) =>
				/\b(while|until|for)\b[\s\S]*\bsleep\b/.test(command) ||
				/\bsleep ([3-9]\d|\d{3,})\b/.test(command)
		),
		'cat waiting for input': count((command) =>
			/(^|[;&|(]\s*|\n\s*)cat\s*>+\s*\S+\s*(2>\S+\s*)?($|[;&\n])/.test(command)
		),
		'check hidden by a pipe': count(
			(command) =>
				/(^|[;&|(]\s*|\n\s*)bun run (?!heavy)[^|;&\n]*(typecheck|check:changed|lint|ci:\w+)[^|;&\n]*(2>&1)?\s*\|\s*(tail|head|grep)/.test(
					command.replaceAll(/[^;&\n]*--dry-run[^;&\n]*/g, '')
				) && !/pipefail|PIPESTATUS/.test(command)
		),
		'exit code of a later command': count(
			(command) =>
				/(vitest|typecheck|check:changed|ci:\w+)[^;\n]*>\s*\S+[^\n]*;\s*(echo|tail)[^\n]*$/.test(
					command
				) && !/exit \$/.test(command)
		),
		// `ci:bundle` and `check:changed` queue themselves.
		'heavy check outside the queue': count((command) =>
			/(^|[;&|(]\s*|\n\s*)(npx |bun run (--cwd \S+ )?)(vue-tsc|typecheck|test:browser|ci:test|ci:typecheck)\b/.test(
				command
			)
		),
		'invented wait ID': inventedIds,
	};
}
