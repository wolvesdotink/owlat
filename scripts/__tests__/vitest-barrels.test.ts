/**
 * vitest.barrels.ts: a test import of a package index is pointed at the module
 * behind the name, and everything it cannot place keeps using the index.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { barrelOrigins, rewriteBarrelImports } from '../../vitest.barrels';

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(join(REPOSITORY_ROOT, 'packages/ui/package.json'));
const ICONS = require.resolve('@coolicons/vue');
const REKA = join(require.resolve('reka-ui/package.json'), '../dist/index.js');

const origins = new Map([
	['Mail', { file: '/icons/mail.js', name: 'default' }],
	['ListRoot', { file: '/list/root.js', name: 'ListRoot_default' }],
]);
const rewrite = (code: string) =>
	rewriteBarrelImports(code, (specifier) => (specifier === 'kit' ? origins : undefined));

describe('rewriteBarrelImports', () => {
	it('imports each name from the module that defines it, under its local name', () => {
		expect(rewrite("import { Mail as M, ListRoot } from 'kit';\nM;")).toBe(
			'import { default as M } from "/icons/mail.js"; import { ListRoot_default as ListRoot } from "/list/root.js";\nM;'
		);
	});

	it('keeps every later line where it was', () => {
		const code = "import {\n\tMail,\n\tListRoot,\n} from 'kit';\nconst here = 1;";
		expect(rewrite(code)?.split('\n').indexOf('const here = 1;')).toBe(4);
	});

	it.each([
		['a namespace import', "import * as kit from 'kit';"],
		['a default import', "import kit from 'kit';"],
		['a side-effect import', "import 'kit';"],
		['a name the index does not place', "import { Mail, Unknown } from 'kit';"],
		['another package', "import { Mail } from 'other';"],
	])('leaves %s alone', (_name, code) => {
		expect(rewrite(code)).toBeNull();
	});
});

describe('barrelOrigins', () => {
	it.each([
		['@coolicons/vue', ICONS, ['Mail', 'Search', 'MailIcon']],
		['reka-ui', REKA, ['ListboxRoot', 'ComboboxRoot', 'PopoverContent']],
	])('hands out the same exports as the %s index', async (_name, index, sample) => {
		const map = barrelOrigins(index);
		const barrel = (await import(pathToFileURL(index).href)) as Record<string, unknown>;
		for (const name of sample) {
			expect(barrel[name], name).toBeDefined();
			const origin = map.get(name)!;
			const direct = (await import(pathToFileURL(origin.file).href)) as Record<string, unknown>;
			expect(direct[origin.name], name).toBe(barrel[name]);
		}
		// Every name of the index is placed, or the package changed its layout and
		// the suites silently went back to loading all of it.
		expect(Object.keys(barrel).filter((name) => !map.has(name))).toEqual([]);
	});
});
