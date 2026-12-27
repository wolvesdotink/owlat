/**
 * scripts/typecheck.ts keeps vue-tsc's build info between runs. The
 * compiler is a stand-in here: these cases check which file a run starts from
 * and what it leaves behind.
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { typecheck, useFullTypecheck } from '../typecheck';

const FILE = 'vue-tsc.tsbuildinfo';
let root: string;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'web-typecheck-'))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const shared = () => join(root, 'shared', FILE);
const own = (checkout: string) => join(root, checkout, 'node_modules/.cache/typecheck', FILE);
const put = (file: string, text: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
};
const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);

/** Runs the check in a checkout whose vue-tsc appends `+` to the build info. */
function check(checkout: string, { full = false, prepare = 0, status = 0, writes = '' } = {}) {
	const calls: string[] = [];
	let startedFrom: string | undefined;
	const exit = typecheck({
		web: join(root, checkout),
		shared: join(root, 'shared'),
		full,
		run: (command, args) => {
			calls.push([command, ...args.filter((arg) => !arg.includes('/'))].join(' '));
			if (command === 'nuxt') return args[0] === 'prepare' ? prepare : status;
			const file = args.at(-1)!;
			startedFrom = read(file);
			writeFileSync(file, writes || `${startedFrom ?? ''}+`);
			return status;
		},
	});
	return { calls, exit, startedFrom };
}

describe('the web typecheck', () => {
	it('starts cold once, then from the last run that passed', () => {
		expect(check('a')).toEqual({
			calls: ['nuxt prepare', 'vue-tsc --noEmit --incremental --tsBuildInfoFile'],
			exit: 0,
			startedFrom: undefined,
		});
		expect(check('a').startedFrom).toBe('+');
		expect(read(own('a'))).toBe('++');
	});

	it('starts a new checkout from the shared copy, and an old one from its own', () => {
		check('a');
		expect(check('b').startedFrom).toBe('+');
		expect(read(shared())).toBe('++');
		put(own('a'), 'mine');
		expect(check('a').startedFrom).toBe('mine');
	});

	it("takes the checkout's own path out of the generated types", () => {
		const types = join(root, 'a/apps/web/.nuxt/types/layouts.d.ts');
		put(types, `typeof import("${join(root, 'a')}/apps/web/app/layouts/admin.vue")`);
		check('a/apps/web');
		expect(read(types)).toContain('("../../../../apps/web/app/layouts/admin.vue")');
	});

	it('keeps a failed run without its errors, for this checkout only', () => {
		check('a');
		const writes = JSON.stringify({
			fileInfos: ['x'],
			semanticDiagnosticsPerFile: [2, [5, ['e']]],
		});
		expect(check('a', { status: 2, writes }).exit).toBe(2);
		expect(JSON.parse(read(own('a'))!)).toEqual({
			fileInfos: ['x'],
			semanticDiagnosticsPerFile: [2, 5],
		});
		expect(read(shared())).toBe('+');
	});

	it.each(['{"fileInfos":["x"]}', '{"fileInf'])(
		'drops what a run left that failed before checking types: %s',
		(writes) => {
			check('a');
			expect(check('a', { status: 1, writes }).exit).toBe(1);
			expect(read(own('a'))).toBe('+');
			expect(readdirSync(dirname(own('a')))).toEqual([FILE]);
		}
	);

	it('stops when the types cannot be generated', () => {
		expect(check('a', { prepare: 3 })).toMatchObject({ calls: ['nuxt prepare'], exit: 3 });
	});

	it('runs the plain check for CI and --full, without any build info', () => {
		put(shared(), 'old');
		expect(check('a', { full: true, status: 2 })).toMatchObject({
			calls: ['nuxt typecheck'],
			exit: 2,
		});
		expect(existsSync(own('a'))).toBe(false);
	});

	it('passes when the shared directory cannot be written', () => {
		put(join(root, 'shared'), 'a file, not a directory');
		expect(check('a').exit).toBe(0);
		expect(read(own('a'))).toBe('+');
	});

	it('allows incremental mode in CI only when opted in, and still honours --full', () => {
		expect(useFullTypecheck({}, [])).toBe(false);
		expect(useFullTypecheck({ CI: 'true' }, [])).toBe(true);
		expect(useFullTypecheck({ CI: 'true', OWLAT_WEB_TYPECHECK_INCREMENTAL: '1' }, [])).toBe(false);
		expect(useFullTypecheck({ CI: 'true', OWLAT_WEB_TYPECHECK_INCREMENTAL: '1' }, ['--full'])).toBe(
			true
		);
	});
});
