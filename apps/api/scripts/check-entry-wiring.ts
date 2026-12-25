/**
 * EVERY CONVEX ENTRY POINT HAS A WAY IN.
 *
 * A Convex function's own suite calls it directly, so `t.mutation(internal.…)`
 * is indistinguishable from production traffic: three ramp seams shipped with
 * no caller and green tests. This walk reads the SOURCE, collects every Convex
 * function exported from `convex/`, and requires each one to be REACHED one of
 * four ways on this deployment:
 *
 *   1. a cron registers it (`internal.<module>.<name>` in `crons.ts` or a module
 *      it delegates registration to);
 *   2. another production Convex module calls it through the generated
 *      `internal`/`api` object, or imports it AND uses the name as a value
 *      (how `http.ts` registers a route handler);
 *   3. a client calls it on `api` — any production module under `apps/**` or
 *      `packages/**`;
 *   4. an out-of-process worker addresses it by string path
 *      (`'<module>:<name>'`, the `ConvexHttpClient` shape).
 *
 * Discovery is pinned as hard as reachability: the builder set is READ from
 * `_generated/server.d.ts`, `lib/authedFunctions.ts`, the `featureGated`
 * wrappers and the exported factories that return a builder, and asserted
 * exactly; an export wrapped in a call this walk cannot classify fails; the two
 * export shapes that hide a door (`export { x }` bound to a builder call and
 * `export default <builder>(`) are refused. Comments are stripped and `typeof`
 * references refused, so prose and type borrows never count as callers.
 *
 * Run by `bun run lint` (apps/api): `bun scripts/check-entry-wiring.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UNREACHED_ENTRIES } from './entryWiringUnreached';
import { PREVIOUS_RELEASE_ENTRIES } from './entryWiringPreviousRelease';
import {
	boundNames,
	createChecker,
	IMPORT_DECLARATION,
	isTestFile,
	productionModules,
	resolveRelative,
	sourceMap,
} from './lib/sourceGraph';

const convexRoot = join(import.meta.dirname, '..', 'convex');
const repoRoot = join(import.meta.dirname, '..', '..', '..');

const { check, expectEmpty, report } = createChecker();

// Production only, comments stripped (lib/sourceGraph.ts owns both policies):
// tests are the fabricated callers this walk exists to see past, and a
// mention in prose is no caller.
const CONVEX_SOURCES = sourceMap(convexRoot, productionModules(convexRoot));
// Every client of this backend, not just the web app: apps/** and packages/**
// minus convex/ itself. These files live outside apps/api, so turbo.json's
// `@owlat/api#lint` inputs list them; widen that glob if this walk widens.
const CLIENT_SOURCES = sourceMap(
	repoRoot,
	['apps', 'packages']
		.flatMap((workspace) =>
			productionModules(join(repoRoot, workspace), { extensions: ['.ts', '.vue'] })
		)
		.filter((file) => !file.startsWith(`${convexRoot}/`))
);

const AUTHED_FUNCTIONS = 'lib/authedFunctions.ts';

function convexSource(file: string): string {
	const source = CONVEX_SOURCES.get(file);
	if (source === undefined) throw new Error(`${file} is missing from the walk`);
	return source;
}

// ─── The builder set, read from source ──────────────────────────────────────

function generatedBuilders(): string[] {
	const declarations = readFileSync(join(convexRoot, '_generated', 'server.d.ts'), 'utf8');
	const declared = /export declare const ([A-Za-z_$][\w$]*):\s*[A-Za-z_$][\w$]*Builder\b/g;
	return [...declarations.matchAll(declared)].flatMap((match) =>
		match[1] === undefined ? [] : [match[1]]
	);
}

function wrapperBuilders(): string[] {
	const exported = [
		...convexSource(AUTHED_FUNCTIONS).matchAll(/export const ([A-Za-z_$][\w$]*)\s*=/g),
	].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
	// `featureGated` (single flag) and `featureGatedAny` (any-of) both return a
	// builder of the wrapped builder's own type, so a module-local
	// `const chatQuery = featureGated(...)` / `const postboxQuery =
	// featureGatedAny(...)` is a door like any other.
	const gated = [...CONVEX_SOURCES.values()].flatMap((source) =>
		[...source.matchAll(/\bconst ([A-Za-z_$][\w$]*)\s*=\s*featureGated(?:Any)?\(/g)].flatMap(
			(match) => (match[1] === undefined ? [] : [match[1]])
		)
	);
	return [...exported, ...gated];
}

// Exported functions that RETURN a builder call (`publicTokenEndpoint`,
// `createAuthenticatedHandler`), bare or with properties attached by
// `Object.assign`. The body is read up to the first line-anchored
// `}` — conservative: an under-read body surfaces as an unclassified wrapper.
function factoryBuilders(direct: readonly string[]): string[] {
	const returnsBuilder = new RegExp(
		`return\\s+(?:Object\\.assign\\(\\s*)?(?:${direct.join('|')})\\s*\\(`
	);
	return [...CONVEX_SOURCES.values()].flatMap((source) =>
		[...source.matchAll(/export function ([A-Za-z_$][\w$]*)[\s\S]*?\n}/g)].flatMap((match) =>
			match[1] !== undefined && returnsBuilder.test(match[0]) ? [match[1]] : []
		)
	);
}

const DIRECT_BUILDERS = [...new Set([...generatedBuilders(), ...wrapperBuilders()])];
const ENTRY_BUILDERS: readonly string[] = [
	...new Set([...DIRECT_BUILDERS, ...factoryBuilders(DIRECT_BUILDERS)]),
].sort();

// A genuinely new builder belongs on this list; a builder that ships without
// landing here means discovery stopped seeing one of the declaration shapes.
const EXPECTED_BUILDERS: readonly string[] = [
	'action',
	'adminMutation',
	'adminQuery',
	'answerModeQuery',
	'assistantMutation',
	'assistantQuery',
	'authedAction',
	'authedIdentityMutation',
	'authedMutation',
	'authedQuery',
	'automationsMutation',
	'automationsQuery',
	'bookingMutation',
	'bookingQuery',
	'campaignsMutation',
	'campaignsQuery',
	'chatMutation',
	'chatQuery',
	'createAuthenticatedHandler',
	'emailGenerationQuery',
	'externalMailAdminMutation',
	'externalMailMutation',
	'externalMailQuery',
	'formsMutation',
	'formsQuery',
	'httpAction',
	'internalAction',
	'internalMutation',
	'internalQuery',
	'knowledgeAdminMutation',
	'knowledgeMutation',
	'mcpMutation',
	'mcpQuery',
	'mutation',
	'ownerMutation',
	'platformAdminMutation',
	'platformAdminQuery',
	'platformSuperadminMutation',
	'postboxMutation',
	'postboxQuery',
	'providerFeedbackWebhook',
	'publicAction',
	'publicMutation',
	'publicQuery',
	'publicTokenEndpoint',
	'query',
	'savedReplyMutation',
	'savedReplyQuery',
	'teamInboxAdminMutation',
	'teamInboxAdminQuery',
	'threadBriefMutation',
	'transactionalMutation',
	'transactionalQuery',
];

// Exports wrapped in a call that is deliberately NOT an entry point — every one
// a factory over plain data. The walk fails on an unclassified wrapper rather
// than assuming it.
const NOT_ENTRY_BUILDERS: Readonly<Record<string, string>> = {
	composeProviderBundles: 'validates and indexes plain provider bundle data',
	composeBundledPlugins: 'folds the generated plugin manifests into one composition object',
	createFeatureFlagRegistry: 'builds the plugin feature-flag lookup map',
	defineStep: 'declares one workspace-deletion step — data the deletion walker reads',
	elementNames: 'builds a set of HTML element names from a word list',
	featureGated: 'RETURNS a builder; its products are collected as builders above',
	featureGatedAny: 'RETURNS a builder (any-of flag floor); same as featureGated',
	fenceMutationBuilder:
		'RETURNS a builder (the write-fenced twin of the one it wraps); `internalMutation` is collected by name',
	gateIds: 'projects a gate list to its ids',
	getBundledPluginFeatureFlagDefinitions: 'reads the generated flag definitions',
	literalUnion: 'builds a Convex validator from a literal tuple',
	mergePolicy: 'merges a file-type policy over the scanner default',
	optionalCountFields: 'builds optional counter column validators from a name tuple',
	urgencyFallbackScore: 'maps an urgency label to its numeric score',
	withPlatformGate: 'RETURNS a builder; its exported products are collected as builders above',
};

// A `migrations/` module is a one-shot backfill an operator runs by hand
// (`convex run migrations/<file>:run`); a caller would be a migration that
// fires itself.
const HAND_RUN_PREFIXES: readonly string[] = ['migrations/'];
// Single entries outside `migrations/` that exist only for an operator to run
// by hand, each with the reason. Exact: an entry that gains a caller, or is
// deleted, fails until its line comes off.
const HAND_RUN_ENTRIES: Readonly<Record<string, string>> = {
	'workspaces/deletion/walker.ts#abort':
		'the operator exit for a workspace deletion that cannot finish (`convex run`)',
	'webhooks/unresolvedFeedback.ts#status':
		'the operator count of bounces and complaints that matched no send, with a sample (`convex run`)',
	'auth/erasure/lifecycle.ts#status':
		'the operator view of an account erasure’s progress and last error (`convex run`)',
	'auth/erasure/lifecycle.ts#retry':
		'the operator retry of a failed account erasure, ahead of the daily re-arm (`convex run`)',
	'mail/interpret/outstanding.ts#sweep':
		'the operator run of the stale-source sweep the needs-reply reconcile cron runs inline (`convex run`)',
	'mail/imap/serverRegistry.ts#status':
		'the operator view of which IMAP server releases reported, before a contract step (`convex run`)',
	'maintenance/workerRegistry.ts#status':
		'the operator view of which worker releases reported per service, before a contract step (`convex run`)',
	'delivery/sendCompletionFailureAdmin.ts#status':
		'the operator view of recorded send completions that threw and their last error (`convex run`)',
	'delivery/sendCompletionFailureAdmin.ts#closeCompletionFailure':
		'the operator close of a completion record the replay cannot finish (`convex run`)',
	'delivery/sendCompletionFailureAdmin.ts#reopenExhaustedCompletionFailures':
		'the operator hand-back of exhausted completion records to the replay cron after a fix (`convex run`)',
	'delivery/stuckSendSweepAdmin.ts#status':
		'the operator view of queued sends the lost-send sweep will fail or cannot judge (`convex run`)',
	'delivery/stuckSendSweepAdmin.ts#failUnanchoredLostSends':
		'the operator pass over lost sends with no recorded first attempt, older than eight days (`convex run`)',
	'mail/interpret/staleFence.ts#release':
		'the operator lift of a thread’s stale interpretation fence; nothing rebuilds a thread (`convex run`)',
};
const isHandRun = (module: string): boolean =>
	HAND_RUN_PREFIXES.some((prefix) => module.startsWith(prefix));

// ─── Discovery ──────────────────────────────────────────────────────────────

// `\s*` around the `=`: the formatter wraps `export const x =\n\tinternalMutation(`.
const ENTRY_DECLARATION = new RegExp(
	`export const ([A-Za-z_$][\\w$]*)\\s*=\\s*(?:${ENTRY_BUILDERS.join('|')})\\s*\\(`,
	'g'
);
const EXPORTED_CALL = /export const ([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\(/g;

interface ConvexEntry {
	readonly module: string;
	readonly name: string;
}

function entriesIn(module: string, source: string): ConvexEntry[] {
	return [...source.matchAll(ENTRY_DECLARATION)].flatMap((match) =>
		match[1] === undefined ? [] : [{ module, name: match[1] }]
	);
}

// `export { x }` bound to a builder call and `export default <builder>(` — the
// shapes that put a Convex function on a module's surface where discovery
// cannot see it. Refused precisely, not at the module surface: `export { … }`
// is live barrel idiom and `export default` is required of schema/http/crons.
function indirectEntryExports(module: string, source: string): string[] {
	const found: string[] = [];
	const builderBinding = (name: string): boolean =>
		new RegExp(`(?:^|\\n)\\s*const ${name}\\s*=\\s*(?:${ENTRY_BUILDERS.join('|')})\\s*\\(`).test(
			source
		);
	for (const clause of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
		for (const specifier of (clause[1] ?? '').split(',')) {
			const name = specifier
				.trim()
				.split(/\s+as\s+/)[0]
				?.trim();
			if (name === undefined || name.length === 0 || /^type\b/.test(name)) continue;
			if (builderBinding(name)) found.push(`${module}#${name} (export { … })`);
		}
	}
	if (new RegExp(`^export default\\s+(?:${ENTRY_BUILDERS.join('|')})\\s*\\(`, 'm').test(source)) {
		found.push(`${module}#default (export default)`);
	}
	return found;
}

const CONVEX_ENTRIES: ConvexEntry[] = [...CONVEX_SOURCES.keys()]
	.sort()
	.flatMap((module) => entriesIn(module, CONVEX_SOURCES.get(module) ?? ''));

// ─── Reachability ───────────────────────────────────────────────────────────

const ANY_IMPORT = /^import\s+[\s\S]*?\s*from\s*'[^']+';/gm;
// `internal.a.b.name` / `api.a.b.name`, with a `typeof` in front refused: that
// is the type-borrowing shape, and the entry it names may have no caller.
const GENERATED_REFERENCE =
	/(?<!typeof\s+)\b(?:internal|api)\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)/g;
// `'mail/imap/fetch:fetchEnvelopes'` — the ConvexHttpClient string path.
const WORKER_REFERENCE = /'([\w/.-]+):([A-Za-z_$][\w$]*)'/g;

/** Everything one module names, indexed once so the walk is a set lookup per entry. */
interface References {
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

function indexReferences(file: string, source: string): References {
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

const CONVEX_REFERENCES = new Map(
	[...CONVEX_SOURCES].map(([file, source]) => [file, indexReferences(file, source)])
);
const CLIENT_REFERENCES = new Map(
	[...CLIENT_SOURCES].map(([file, source]) => [file, indexReferences(file, source)])
);

const generatedPath = (entry: ConvexEntry): string =>
	`${entry.module.replace(/\.ts$/, '').split('/').join('.')}.${entry.name}`;
const workerPath = (entry: ConvexEntry): string =>
	`${entry.module.replace(/\.ts$/, '')}:${entry.name}`;

/**
 * The files behind each name, so finding an entry's callers is a lookup. Asking
 * every file about every entry is thousands of files times thousands of entries.
 */
function filesBy(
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

// A generated path has dots and no colon, a worker path has the colon, so one
// index holds both.
const addressedNames = ({ generated, workers }: References) => [...generated, ...workers];
const CONVEX_ADDRESSERS = filesBy(CONVEX_REFERENCES, addressedNames);
const CLIENT_ADDRESSERS = filesBy(CLIENT_REFERENCES, addressedNames);
const CONVEX_IMPORTERS = filesBy(CONVEX_REFERENCES, ({ imports }) =>
	imports.flatMap(({ targets, names }) =>
		targets.flatMap((target) => names.map((name) => `${target}#${name}`))
	)
);

function addressersOf(
	index: ReadonlyMap<string, ReadonlySet<string>>,
	entry: ConvexEntry
): string[] {
	return [...(index.get(generatedPath(entry)) ?? []), ...(index.get(workerPath(entry)) ?? [])];
}

function addresses(references: References, entry: ConvexEntry): boolean {
	return (
		references.generated.has(generatedPath(entry)) || references.workers.has(workerPath(entry))
	);
}

// A value import wires an entry up only if the importer USES the name as a
// value; `typeof x` is `import type` one syntax over and is refused.
function importersUsing(entry: ConvexEntry): string[] {
	const use = new RegExp(`(?<!typeof\\s+)(?<![\\w$.])${entry.name}\\b`);
	return [...(CONVEX_IMPORTERS.get(label(entry)) ?? [])].filter((file) =>
		use.test(CONVEX_REFERENCES.get(file)?.body ?? '')
	);
}

function callersOf(entry: ConvexEntry): string[] {
	const callers = new Set([...addressersOf(CONVEX_ADDRESSERS, entry), ...importersUsing(entry)]);
	callers.delete(entry.module);
	for (const file of addressersOf(CLIENT_ADDRESSERS, entry)) callers.add(`client:${file}`);
	return [...callers].sort();
}

const label = (entry: ConvexEntry): string => `${entry.module}#${entry.name}`;

// Pass one: cross-module callers. Pass two: a REACHED entry handing a SIBLING
// of the same module to the scheduler is a live continuation, iterated to a
// fixed point. An entry whose only same-module reference is itself stays an
// orphan (the self-schedule refusal).
function reachedEntries(entries: readonly ConvexEntry[]): ReadonlySet<string> {
	const reached = new Set(entries.filter((entry) => callersOf(entry).length > 0).map(label));
	let grew = true;
	while (grew) {
		grew = false;
		for (const entry of entries) {
			if (reached.has(label(entry))) continue;
			const own = CONVEX_REFERENCES.get(entry.module);
			if (own === undefined || !addresses(own, entry)) continue;
			const throughSibling = entries.some(
				(other) =>
					other.module === entry.module && other.name !== entry.name && reached.has(label(other))
			);
			if (throughSibling) {
				reached.add(label(entry));
				grew = true;
			}
		}
	}
	return reached;
}

// ─── The checks ─────────────────────────────────────────────────────────────

check(CONVEX_SOURCES.size > 500, `walked only ${CONVEX_SOURCES.size} backend modules`);
check(CLIENT_SOURCES.size > 500, `walked only ${CLIENT_SOURCES.size} client modules`);
expectEmpty(
	[...CONVEX_SOURCES.keys(), ...CLIENT_SOURCES.keys()].filter(
		(file) => file.includes('__tests__') || isTestFile(file)
	),
	'the walk includes test files'
);
for (const landmark of ['crons.ts', 'delivery/cronRegistration.ts']) {
	check(CONVEX_SOURCES.has(landmark), `${landmark} dropped out of the backend walk`);
}
for (const landmark of [
	'apps/web/app/pages/dashboard/admin/delivery/advanced/controls.vue',
	'apps/web/server/api/system/update.post.ts',
	'apps/mail-sync/src/convex.ts',
]) {
	check(CLIENT_SOURCES.has(landmark), `${landmark} dropped out of the client walk`);
}

check(
	JSON.stringify(ENTRY_BUILDERS) === JSON.stringify(EXPECTED_BUILDERS),
	`the builder set changed: ${JSON.stringify(ENTRY_BUILDERS)} — a new builder joins EXPECTED_BUILDERS, a missing one means discovery stopped seeing a declaration shape`
);

expectEmpty(
	[...CONVEX_SOURCES.entries()].flatMap(([module, source]) =>
		[...source.matchAll(EXPORTED_CALL)]
			.filter(
				(match) =>
					!ENTRY_BUILDERS.includes(match[2] ?? '') && !((match[2] ?? '') in NOT_ENTRY_BUILDERS)
			)
			.map((match) => `${module}#${match[1]} = ${match[2]}(`)
	),
	'an export is wrapped in a call this walk cannot classify — it joins ENTRY_BUILDERS if it builds a Convex function, or NOT_ENTRY_BUILDERS with the reason it is no door:'
);
for (const wrapper of Object.keys(NOT_ENTRY_BUILDERS)) {
	check(!ENTRY_BUILDERS.includes(wrapper), `${wrapper} is both a builder and a non-door`);
}

expectEmpty(
	[...CONVEX_SOURCES.entries()].flatMap(([module, source]) => indirectEntryExports(module, source)),
	'a module puts a Convex function on its surface with `export { … }` or `export default` — invisible to this walk, so declare it as `export const <name> = <builder>(`:'
);

check(CONVEX_ENTRIES.length > 1_400, `found only ${CONVEX_ENTRIES.length} entry points`);
for (const landmark of [
	'delivery/rampControllerCron.ts#runRampController',
	'delivery/rampControls.ts#setCellPause',
]) {
	check(
		CONVEX_ENTRIES.some((entry) => label(entry) === landmark),
		`${landmark} not discovered`
	);
}

const reached = reachedEntries(CONVEX_ENTRIES);
expectEmpty(
	Object.keys(HAND_RUN_ENTRIES).filter(
		(entry) => !CONVEX_ENTRIES.some((e) => label(e) === entry) || reached.has(entry)
	),
	'a hand-run entry gained a caller or was deleted — take its line out of HAND_RUN_ENTRIES:'
);
const unreachedWithShims = CONVEX_ENTRIES.filter(
	(entry) =>
		!isHandRun(entry.module) && !(label(entry) in HAND_RUN_ENTRIES) && !reached.has(label(entry))
).map(label);
const unreached = unreachedWithShims.filter((entry) => !(entry in PREVIOUS_RELEASE_ENTRIES));

expectEmpty(
	Object.keys(PREVIOUS_RELEASE_ENTRIES).filter((entry) => !unreachedWithShims.includes(entry)),
	'a previous-release entry gained a caller or was deleted — take its line out of PREVIOUS_RELEASE_ENTRIES:'
);

expectEmpty(
	unreached.filter((entry) => !UNREACHED_ENTRIES.includes(entry)),
	'a Convex entry point has no cron registration, no production caller, no client call and no worker path — register it, call it, or delete it (UNREACHED_ENTRIES is for pre-existing debt only):'
);
expectEmpty(
	UNREACHED_ENTRIES.filter((entry) => !unreached.includes(entry)),
	'a ledger entry is now reachable, or was deleted — take its line out of UNREACHED_ENTRIES:'
);
expectEmpty(
	UNREACHED_ENTRIES.filter((entry) => entry.startsWith('delivery/ramp')),
	'the ramp — the reason this walk exists — may carry nothing on the ledger:'
);
// The one entry whose only non-test caller is a cron table; it also
// self-schedules, which is precisely the reference the walk must not credit.
check(
	JSON.stringify(
		callersOf({ module: 'delivery/rampControllerCron.ts', name: 'runRampController' })
	) === JSON.stringify(['delivery/cronRegistration.ts']),
	'runRampController must be reached through its cron registration and nothing else'
);

report(
	'check-entry-wiring',
	`${CONVEX_ENTRIES.length} entry points, ${UNREACHED_ENTRIES.length} on the ledger, ${Object.keys(PREVIOUS_RELEASE_ENTRIES).length} kept for the previous release`
);
