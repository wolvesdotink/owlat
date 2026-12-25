/**
 * Points test imports of large re-export lists at the files behind the names.
 *
 * Vitest runs every test file in a worker of its own and imports packages from
 * node_modules unbundled, so `import { Mail } from '@coolicons/vue'` evaluates
 * the package's whole index, one module per icon, once per test file. The
 * production build never pays that: the bundler drops what is not used. This
 * plugin rewrites such an import to the module that defines the name, which is
 * the same module instance the index would hand out.
 *
 * Only plain named imports are rewritten. Anything else (a namespace import, a
 * name the index does not re-export directly, `vi.mock` of the package) keeps
 * going through the index and behaves as before.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseAst, type Plugin } from 'vite';

interface Origin {
	/** Absolute path of the module that defines the export. */
	readonly file: string;
	/** Its export name there; `default` included. */
	readonly name: string;
}

type Name = { type: string; name?: string; value?: unknown };
const nameOf = (node: Name): string => (node.type === 'Literal' ? String(node.value) : node.name!);

/** Every name `indexFile` re-exports straight from another module, and which one. */
export function barrelOrigins(indexFile: string): Map<string, Origin> {
	const directory = dirname(indexFile);
	const imported = new Map<string, Origin>();
	const origins = new Map<string, Origin>();
	const program = parseAst(readFileSync(indexFile, 'utf8'));
	for (const node of program.body) {
		if (node.type === 'ImportDeclaration' && node.source.value.startsWith('.')) {
			const file = resolve(directory, node.source.value);
			for (const specifier of node.specifiers) {
				if (specifier.type === 'ImportNamespaceSpecifier') continue;
				const name =
					specifier.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(specifier.imported);
				imported.set(specifier.local.name, { file, name });
			}
		}
	}
	for (const node of program.body) {
		if (node.type !== 'ExportNamedDeclaration') continue;
		for (const specifier of node.specifiers) {
			const local = nameOf(specifier.local);
			const origin = !node.source
				? imported.get(local)
				: node.source.value.startsWith('.')
					? { file: resolve(directory, node.source.value), name: local }
					: undefined;
			if (origin && existsSync(origin.file)) origins.set(nameOf(specifier.exported), origin);
		}
	}
	return origins;
}

/** `code` with the named imports of each barrel replaced, or null when none is. */
export function rewriteBarrelImports(
	code: string,
	originsOf: (specifier: string) => ReadonlyMap<string, Origin> | undefined
): string | null {
	let result = '';
	let end = 0;
	for (const node of parseAst(code).body) {
		if (node.type !== 'ImportDeclaration' || node.specifiers.length === 0) continue;
		const origins = originsOf(node.source.value);
		if (!origins) continue;
		const imports: string[] = [];
		for (const specifier of node.specifiers) {
			const origin =
				specifier.type === 'ImportSpecifier' ? origins.get(nameOf(specifier.imported)) : undefined;
			if (!origin) break;
			imports.push(
				`import { ${origin.name} as ${specifier.local.name} } from ${JSON.stringify(origin.file)};`
			);
		}
		if (imports.length !== node.specifiers.length) continue;
		// Keeps the line count, so stack traces and coverage still map.
		const lines = code.slice(node.start, node.end).split('\n').length - 1;
		result += code.slice(end, node.start) + imports.join(' ') + '\n'.repeat(lines);
		end = node.end;
	}
	return end === 0 ? null : result + code.slice(end);
}

/** The vitest plugin, for the packages whose index lists every module they have. */
export function directBarrelImports(packages: readonly string[]): Plugin {
	const byIndex = new Map<string, ReadonlyMap<string, Origin>>();
	return {
		name: 'owlat:direct-barrel-imports',
		// After the Vue plugin, so a component's compiled script is covered too.
		enforce: 'post',
		async transform(code, id) {
			if (id.includes('/node_modules/')) return null;
			const found = new Map<string, ReadonlyMap<string, Origin>>();
			for (const name of packages) {
				if (!code.includes(name)) continue;
				const index = (await this.resolve(name, id))?.id.replace(/\?.*$/, '');
				if (!index || !existsSync(index)) continue;
				const origins = byIndex.get(index) ?? barrelOrigins(index);
				byIndex.set(index, origins);
				found.set(name, origins);
			}
			if (found.size === 0) return null;
			const rewritten = rewriteBarrelImports(code, (specifier) => found.get(specifier));
			return rewritten === null ? null : { code: rewritten, map: null };
		},
	};
}
