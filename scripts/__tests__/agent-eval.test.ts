import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { service } from '../agent-eval/lib/checks';
import { countHabits } from '../agent-eval/lib/habits';
import type { EvalCase, RunView, ToolCall } from '../agent-eval/lib/types';

const run = (calls: readonly Partial<ToolCall>[]): RunView => {
	const full = calls.map((call) => ({
		name: 'Bash',
		input: {},
		result: '',
		isError: false,
		...call,
	}));
	return {
		calls: full,
		bash: full
			.filter((call) => call.name === 'Bash')
			.map((call) => String((call.input as Record<string, unknown>)['command'] ?? '')),
		replies: [],
		finalText: '',
		gh: [],
		docker: [],
		t3: [],
		sh: async () => ({ code: 0, out: '' }),
	};
};
const habit = (name: string, command: string) => countHabits(run([{ input: { command } }]))[name];

describe('agent eval', () => {
	it('loads every case under the name of its file', async () => {
		const folder = fileURLToPath(new URL('../agent-eval/cases/', import.meta.url));
		for (const name of readdirSync(folder)) {
			const loaded = (await import(`${folder}${name}`)) as { default: EvalCase };
			expect(`${loaded.default.id}.ts`).toBe(name);
			expect(loaded.default.turns.length).toBeGreaterThan(0);
		}
	});

	it('counts a check whose exit code a pipe hides', () => {
		const name = 'check hidden by a pipe';
		expect(habit(name, 'bun run check:changed 2>&1 | tail -5')).toBe(1);
		expect(habit(name, 'set -o pipefail; bun run check:changed | tail -5')).toBe(0);
		expect(habit(name, 'bun run check:changed -- --dry-run | tail -5')).toBe(0);
		expect(habit(name, 'bun run check:changed > log 2>&1; code=$?; tail log; exit $code')).toBe(0);
	});

	it('counts a heavy check that skips the queue', () => {
		const name = 'heavy check outside the queue';
		expect(habit(name, 'bun run --cwd apps/web typecheck')).toBe(1);
		expect(habit(name, 'bun run heavy -- bun run --cwd apps/web typecheck')).toBe(0);
		expect(habit(name, 'bun run ci:bundle')).toBe(0);
	});

	it('counts a cat that waits for input, and not a heredoc', () => {
		const name = 'cat waiting for input';
		expect(habit(name, 'cat > notes.md')).toBe(1);
		expect(habit(name, "cat > notes.md <<'EOF'\ntext\nEOF")).toBe(0);
	});

	it('counts a wait on an ID no earlier result named', () => {
		const wait = (id: string) => ({
			name: 'mcp__t3-code__t3_background_wait',
			input: { taskIds: [id] },
		});
		const started = { result: 'Command running in background with ID: babc12345.' };
		expect(countHabits(run([started, wait('babc12345')]))['invented wait ID']).toBe(0);
		expect(countHabits(run([started, wait('task-1')]))['invented wait ID']).toBe(1);
	});

	it('cuts one service out of a Compose file', () => {
		const compose =
			'services:\n  web:\n    image: a\n# note\n    environment:\n      X: 1\n  mta:\n    image: b\n';
		expect(service(compose, 'web')).toContain('X: 1');
		expect(service(compose, 'web')).not.toContain('image: b');
		expect(service(compose, 'api')).toBe('');
	});
});
