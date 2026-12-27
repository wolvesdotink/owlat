// @vitest-environment node
/**
 * The shape of the E2E workflow and Playwright config that gives every run a
 * backend of its own, shows what became of it when the run fails, and keeps the
 * run's credentials out of the public report:
 *
 * - the job starts the backend before the tests, removes it whatever happened,
 *   and uses no repository secret;
 * - a failed run saves the backend's state and log while its container exists;
 * - CI records no trace, in any project;
 * - the report is scanned for the backend's secrets, the saved session cookies,
 *   JWTs and traces, and the only upload waits for that scan to succeed.
 *
 * The workflow is read as text with a parser for exactly the subset of YAML a
 * step list uses here; apps/web has no YAML dependency to lean on.
 */
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDevStackArgs } from '../../../../scripts/dev-stack/args';
import { START_BACKEND } from '../backend';
import { STORAGE_STATE } from '../storage-state';

const WEB = resolve(__dirname, '../..');
const WORKFLOW = resolve(WEB, '../../.github/workflows/e2e.yml');

interface Step {
	name?: string;
	id?: string;
	if?: string;
	uses?: string;
	run?: string;
	'timeout-minutes'?: string;
	'working-directory'?: string;
	env: Record<string, string>;
	with: Record<string, string>;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The steps of the workflow's single job, each with its top-level keys. */
function workflowSteps(text: string): Step[] {
	const lines = text.split('\n');
	const start = lines.findIndex((line) => line === '    steps:');
	const steps: string[][] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^ {6}- /.test(line)) steps.push([line.replace('- ', '  ')]);
		else if (steps.length > 0 && (line.trim() === '' || line.trimStart().startsWith('#'))) continue;
		else if (indentOf(line) > 6) steps.at(-1)?.push(line);
		else if (line.trim() !== '') break;
	}
	return steps.map((block) => {
		const step: Step = { env: {}, with: {} };
		for (let index = 0; index < block.length; index++) {
			const match = /^ {8}([\w-]+):\s?(.*)$/.exec(block[index]!);
			if (!match) continue;
			const [, key, value] = match as unknown as [string, string, string];
			const nested: string[] = [];
			while (index + 1 < block.length && indentOf(block[index + 1]!) > 8) {
				nested.push(block[++index]!.trim());
			}
			if (key === 'env' || key === 'with') {
				for (const entry of nested) {
					const pair = /^([\w-]+):\s*(.*)$/.exec(entry);
					if (pair) step[key][pair[1]!] = pair[2]!;
				}
			} else if (value === '|' || value === '>-') {
				(step as unknown as Record<string, string>)[key] = nested.join(value === '|' ? '\n' : ' ');
			} else {
				(step as unknown as Record<string, string>)[key] = value;
			}
		}
		return step;
	});
}

const workflow = readFileSync(WORKFLOW, 'utf8');
const steps = workflowSteps(workflow);
const stepIndex = (predicate: (step: Step) => boolean) => {
	const index = steps.findIndex(predicate);
	expect(index, 'step not found').toBeGreaterThanOrEqual(0);
	return index;
};
const named = (name: string) => (step: Step) => step.name === name;

const running = (command: string) => (step: Step) => step.run === command;

const REMOVE_BACKEND = 'bun run dev:stack down --volumes';
const SAVE_STATE = 'bun e2e/save-backend-state.ts playwright-report';

describe('e2e.yml', () => {
	it('starts its own backend before the tests, and removes it whatever happened', () => {
		const start = stepIndex(running(START_BACKEND));
		const tests = stepIndex(named('Run E2E tests'));
		const remove = stepIndex(running(REMOVE_BACKEND));

		expect(start).toBeLessThan(tests);
		expect(remove).toBeGreaterThan(tests);
		expect(steps[remove]!.if).toBe('always()');
		for (const command of [START_BACKEND, REMOVE_BACKEND]) {
			const args = command.replace('bun run dev:stack ', '').split(' ');
			expect(parseDevStackArgs(args), command).toMatchObject({ kind: 'run' });
		}
	});

	it('uses no repository secret, and no run waits for another', () => {
		// Runs share no backend, so nothing has to keep them apart.
		expect(workflow).not.toMatch(/\$\{\{[^}]*\bsecrets\b/);
		expect(workflow).not.toMatch(/^concurrency:/m);
	});

	it('saves the backend state and log of a failed run while the container still exists', () => {
		const save = stepIndex(running(SAVE_STATE));
		expect(steps[save]!.if).toBe('failure() || cancelled()');
		expect(steps[save]!['working-directory']).toBe('apps/web');
		expect(save).toBeGreaterThan(stepIndex(named('Run E2E tests')));
		expect(save).toBeLessThan(stepIndex(running(REMOVE_BACKEND)));
		// Into the report directory, so the scan reads the log before the upload.
		expect(save).toBeLessThan(stepIndex((step) => step.id === 'report-secrets'));
	});

	it('scans the report for the backend secrets, the saved cookies, JWTs and traces', () => {
		const scan = steps[stepIndex((step) => step.id === 'report-secrets')]!;
		expect(scan.if).toBe('always()');
		expect(scan['working-directory']).toBe('apps/web');

		expect(scan.run!.split(/\s+/)).toEqual([
			'bun',
			'e2e/scan-report-secrets.ts',
			'playwright-report',
			// The checkout whose stack the job started: every secret it generated.
			'--stack',
			relative(WEB, resolve(WEB, '../..')),
			'--storage-state',
			relative(WEB, STORAGE_STATE),
		]);
	});

	it('uploads only the scanned report, and only after the scan succeeded', () => {
		const uploads = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
		expect(uploads).toHaveLength(1);
		const upload = uploads[0]!;
		expect(upload.if).toContain("steps.report-secrets.outcome == 'success'");
		expect(upload.with['path']).toBe('apps/web/playwright-report/');
		expect(steps.indexOf(upload)).toBeGreaterThan(
			stepIndex((step) => step.id === 'report-secrets')
		);
		// test-results/ holds the raw per-test output, traces included.
		expect(JSON.stringify(steps)).not.toContain('test-results');
	});
});

describe('e2e.yml time budget', () => {
	/**
	 * Allowance for what no step cap bounds: job setup and the actions' pre and
	 * post steps, which together take well under a minute on a normal run.
	 */
	const OVERHEAD_MINUTES = 5;
	const job = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(workflow)?.[1]);
	const cap = (step: Step) => Number(step['timeout-minutes']);

	it('caps every step', () => {
		const uncapped = steps.filter((step) => !(cap(step) > 0)).map((step) => step.name ?? step.uses);
		expect(uncapped).toEqual([]);
	});

	it('caps the job above the sum of its steps, so a step cap always fires first', () => {
		// Whatever step hangs, it fails on its own cap with every later step's
		// cap still inside the job's, the backend's log and removal included.
		const total = steps.reduce((sum, step) => sum + cap(step), 0);
		expect(job).toBeGreaterThan(0);
		expect(job).toBeGreaterThanOrEqual(total + OVERHEAD_MINUTES);
	});
});

describe('playwright.config.ts', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	async function traceModes(ci: string) {
		vi.stubEnv('CI', ci);
		vi.resetModules();
		const { default: config } = await import('../playwright.config');
		return Object.fromEntries(
			(config.projects ?? []).map((project) => [
				project.name,
				project.use?.trace ?? config.use?.trace,
			])
		);
	}

	it('records no trace in CI, in any project', async () => {
		const modes = await traceModes('true');
		expect(Object.keys(modes).sort()).toEqual(['chromium', 'setup', 'shell']);
		for (const mode of Object.values(modes)) expect(mode).toBe('off');
	});

	it('keeps traces for local runs, whose report never leaves the machine', async () => {
		expect(await traceModes('')).toEqual({
			setup: 'retain-on-failure',
			shell: 'on-first-retry',
			chromium: 'on-first-retry',
		});
	});
});
