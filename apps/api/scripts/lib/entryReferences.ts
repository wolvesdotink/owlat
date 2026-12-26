/**
 * What each module names that could reach a Convex entry, and the index from a
 * name back to its files. `check-entry-wiring.ts` looks callers up in it.
 */
import { boundNames, IMPORT_DECLARATION, resolveRelative } from './sourceGraph';

const ANY_IMPORT = /^import\s+[\s\S]*?\s*from\s*'[^']+';/gm;
// `internal.a.b.name` / `api.a.b.name`, with a `typeof` in front refused: that
// is the type-borrowing shape, and the entry it names may have no caller.
const GENERATED_REFERENCE =
	/(?<!typeof\s+)\b(?:internal|api)\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)/g;
// `'mail/imap/fetch:fetchEnvelopes'` — the ConvexHttpClient string path.
const WORKER_REFERENCE = /'([\w/.-]+):([A-Za-z_$][\w$]*)'/g;

/** Everything one module names, indexed once so the walk is a set lookup per entry. */
export interface References {
	/** Dotted generated paths and every dotted prefix of them (`a.b.c` names `a/b.ts#c` too). */
	readonly generated: ReadonlySet<string>;
	readonly workers: ReadonlySet<string>;
	readonly imports: readonly {
		readonly targets: readonly string[];
		readonly names: readonly string[];
	}[];
	/** The source with its import statements cut, so a binding never counts as its own use. */
	readonly body: string;
}

export function indexReferences(file: string, source: string): References {
	const generated = new Set<string>();
	for (const match of source.matchAll(GENERATED_REFERENCE)) {
		const parts = (match[1] ?? '').split('.');
		for (let depth = 2; depth <= parts.length; depth += 1)
			generated.add(parts.slice(0, depth).join('.'));
	}
	const workers = new Set<string>();
	for (const match of source.matchAll(WORKER_REFERENCE)) workers.add(`${match[1]}:${match[2]}`);
	const imports = [...source.matchAll(IMPORT_DECLARATION)].map((match) => ({
		targets: resolveRelative(file, match[2] ?? ''),
		names: boundNames(match[1] ?? ''),
	}));
	return { generated, workers, imports, body: source.replace(ANY_IMPORT, '') };
}

/**
 * The files behind each name, so finding an entry's callers is a lookup. Asking
 * every file about every entry is thousands of files times thousands of entries.
 */
export function filesBy(
	references: ReadonlyMap<string, References>,
	keysOf: (references: References) => Iterable<string>
): ReadonlyMap<string, ReadonlySet<string>> {
	const index = new Map<string, Set<string>>();
	for (const [file, named] of references) {
		for (const key of keysOf(named)) {
			const files = index.get(key);
			if (files) files.add(file);
			else index.set(key, new Set([file]));
		}
	}
	return index;
}
