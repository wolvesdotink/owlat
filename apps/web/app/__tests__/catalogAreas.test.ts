// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { areasForPath } from '~~/i18n/areaRuntime';
import {
	BOOT_NAMESPACES,
	htmlMessageKeys,
	keyReferences,
	leafKeys,
	pageArea,
	planCatalogAreas,
	splitCatalog,
	type CatalogPlan,
} from '~~/i18n/catalogAreas';
import { completeCatalogs, type MessageCatalog } from '~~/i18n/completeCatalogs';
import {
	buildSourceGraph,
	componentKey,
	listSourceFiles,
	reachableFrom,
	type SourceGraph,
} from '~~/i18n/sourceGraph';
import { planSourceCatalog, SOURCE_ROOTS } from '~~/i18n/writeCatalogs';

/**
 * A build cuts the app catalog into a boot catalog and route-area chunks (plan
 * 3.4). A message that lands in the wrong chunk renders as its key path on some
 * screen, so these pin the cut: on a synthetic app where every case is known,
 * and on the real one, where the union must be the source catalog and every
 * key the always-on code names must ship at boot.
 */

/** Bytes of the English boot catalog's JSON, with headroom for new always-on copy. */
const BOOT_CATALOG_CEILING = 200_000;

function deepMerge(target: MessageCatalog, source: MessageCatalog): MessageCatalog {
	for (const [key, value] of Object.entries(source)) {
		const existing = target[key];
		if (typeof value === 'object' && typeof existing === 'object') deepMerge(existing, value);
		else target[key] = typeof value === 'object' ? deepMerge({}, value) : value;
	}
	return target;
}

describe('pageArea', () => {
	it('gives each dashboard section and each top-level page its own area', () => {
		expect(pageArea('dashboard/admin/team/index.vue')).toEqual({
			path: '/dashboard/admin',
			exact: false,
			area: 'dashboard-admin',
		});
		expect(pageArea('dashboard/answer.vue')?.area).toBe('dashboard-answer');
		expect(pageArea('setup/index.vue')).toEqual({ path: '/setup', exact: false, area: 'setup' });
		expect(pageArea('terms.vue')).toEqual({ path: '/terms', exact: false, area: 'terms' });
	});

	it('cuts a listed section one segment deeper', () => {
		expect(pageArea('dashboard/send/transactional/[id]/edit.vue')).toEqual({
			path: '/dashboard/send/transactional',
			exact: false,
			area: 'dashboard-send-transactional',
		});
		expect(pageArea('dashboard/send/transactional/index.vue')?.area).toBe(
			'dashboard-send-transactional'
		);
		expect(pageArea('dashboard/send/emails/[id]/edit.vue')?.area).toBe('dashboard-send');
		expect(pageArea('dashboard/send/index.vue')?.area).toBe('dashboard-send');
	});

	it('keeps the dashboard home to its own path', () => {
		expect(pageArea('dashboard/index.vue')).toEqual({
			path: '/dashboard',
			exact: true,
			area: 'dashboard',
		});
	});

	it('ships the auth pages, the root page and dynamic area segments at boot', () => {
		expect(pageArea('auth/login.vue')).toBeNull();
		expect(pageArea('index.vue')).toBeNull();
		expect(pageArea('[slug].vue')).toBeNull();
		expect(pageArea('dashboard/[id].vue')).toBeNull();
		expect(pageArea('dashboard.vue')).toBeNull();
	});
});

it('reads a Windows relative path the same way', () => {
	expect(pageArea('dashboard\\admin\\instance\\ai-replies.vue')).toEqual({
		path: '/dashboard/admin',
		exact: false,
		area: 'dashboard-admin',
	});
	expect(pageArea('setup\\index.vue')?.area).toBe('setup');
	expect(pageArea('auth\\login.vue')).toBeNull();
});

describe('componentKey', () => {
	it('names a component the way Nuxt registers it', () => {
		expect(componentKey('postbox/PostboxReader.vue')).toBe('postboxreader');
		expect(componentKey('agent-tasks/TaskCardRenderer.vue')).toBe('agenttaskstaskcardrenderer');
		expect(componentKey('shell/index.vue')).toBe('shell');
		expect(componentKey('AppCommandPalette.vue')).toBe('appcommandpalette');
		expect(componentKey('ui/Button.client.vue')).toBe('uibutton');
	});

	it('names a component from a Windows relative path the same way', () => {
		expect(componentKey('postbox\\PostboxReader.vue')).toBe('postboxreader');
		expect(componentKey('admin\\instance\\AiReplies.vue')).toBe('admininstanceaireplies');
		expect(componentKey('shell\\index.vue')).toBe('shell');
	});
});

describe('buildSourceGraph', () => {
	/** The components `source` reaches in an app that has `Used` and `Mentioned`. */
	function componentsReachedBy(file: string, source: string): string[] {
		const appDir = mkdtempSync(join(tmpdir(), 'source-graph-'));
		try {
			const write = (path: string, text: string) => {
				mkdirSync(dirname(join(appDir, path)), { recursive: true });
				writeFileSync(join(appDir, path), text);
			};
			write('components/Used.vue', '<template><i /></template>');
			write('components/Mentioned.vue', '<template><i /></template>');
			write(file, source);
			const graph = buildSourceGraph({ appDir, rootDir: appDir, layerDirs: [] });
			return [...graph.edges.get(join(appDir, file))!].map((path) => relative(appDir, path)).sort();
		} finally {
			rmSync(appDir, { recursive: true, force: true });
		}
	}

	it('reads no use into a comment on its own lines', () => {
		const script = [
			'/**',
			' * Shown by Mentioned.',
			' */',
			'\t// Mentioned lists these.',
			"\t/* Mentioned */ export const name = 'Used';",
		].join('\n');
		expect(componentsReachedBy('composables/useNames.ts', script)).toEqual(['components/Used.vue']);
		const page = '<template>\n\t<!-- like\n\t<Mentioned /> -->\n\t<Used />\n</template>';
		expect(componentsReachedBy('pages/index.vue', page)).toEqual(['components/Used.vue']);
	});

	it('keeps the code around comment markers inside a line', () => {
		const script = [
			"const url = 'https://example.com'; const a = Used; // Mentioned",
			"const accept = 'image/*'; const b = Mentioned; const all = '*/*';",
		].join('\n');
		expect(componentsReachedBy('utils/links.ts', script)).toEqual([
			'components/Mentioned.vue',
			'components/Used.vue',
		]);
	});
});

describe('keyReferences', () => {
	const catalog: MessageCatalog = { a: { b: { c: 'C' } }, d: { e: 'E' } };

	it('tells a full key from the stem of a key built at runtime', () => {
		const refs = keyReferences(catalog, "t('a.b.c'); t(`a.b.${x}`); obj.a.b.c; 'x.y';");
		expect([...refs.leaves]).toEqual(['a.b.c']);
		expect([...refs.prefixes]).toEqual(['a.b']);
	});
});

describe('htmlMessageKeys', () => {
	it('flags a message carrying markup and leaves placeholders and arrows alone', () => {
		const catalog: MessageCatalog = {
			a: { bold: 'Hi <b>there</b>', link: '<a href="/x">x</a>' },
			b: { placeholder: 'Hi {name}', arrow: 'a -> b', lessThan: '1 < 2' },
		};
		expect(htmlMessageKeys(catalog)).toEqual(['a.bold', 'a.link']);
	});
});

describe('planCatalogAreas on a known app', () => {
	const app = '/app';
	const f = (path: string) => `${app}/${path}`;
	const sources: Record<string, string> = {
		[f('layouts/default.vue')]: "t('common.save'); t('components.nav.title')",
		[f('components/nav/Nav.vue')]: "t('components.nav.link')",
		[f('pages/auth/login.vue')]: "t('dashboard.login.title')",
		[f('pages/dashboard/admin/index.vue')]:
			"t('dashboard.admin.title'); t('components.table.head')",
		[f('pages/dashboard/send/index.vue')]: "t('dashboard.send.title'); t('components.table.head')",
		[f('pages/dashboard/send/built.vue')]: 't(`dashboard.send.status.${s}`)',
		[f('pages/dashboard/admin/shared.vue')]:
			"t('shared.adminOnly.title'); t(`shared.adminOnly.kinds.${k}`)",
		[f('components/table/Table.vue')]: "t('components.table.cell')",
		[f('components/nav/NavStatus.vue')]: "t(`dashboard.nav.state.${s}`); t('shared.navOnly')",
		[f('components/orphan/Orphan.vue')]: "t('components.orphan.text')",
	};
	const edges: Record<string, string[]> = {
		[f('layouts/default.vue')]: [f('components/nav/Nav.vue'), f('components/nav/NavStatus.vue')],
		[f('pages/dashboard/admin/index.vue')]: [f('components/table/Table.vue')],
		[f('pages/dashboard/send/index.vue')]: [f('components/table/Table.vue')],
	};
	const graph: SourceGraph = {
		sources: new Map(Object.entries(sources)),
		edges: new Map(Object.keys(sources).map((file) => [file, new Set(edges[file] ?? [])])),
	};
	const catalog: MessageCatalog = {
		common: { save: 'Save' },
		shared: {
			thing: 'Shared thing',
			navOnly: 'Nav only',
			adminOnly: { title: 'Admin only', kinds: { a: 'A' } },
			fromBackend: { b: 'B' },
		},
		components: {
			nav: { title: 'Nav', link: 'Link' },
			table: { head: 'Head', cell: 'Cell' },
			orphan: { text: 'Orphan' },
		},
		dashboard: {
			login: { title: 'Sign in' },
			nav: { state: { open: 'Open' } },
			admin: { title: 'Admin', backend: 'From the backend', unused: 'Unused' },
			send: { title: 'Send', status: { queued: 'Queued' } },
		},
	};
	const plan = planCatalogAreas({
		catalog,
		graph,
		appDir: app,
		layerDirs: [],
		externalSources: [
			"throw new Error('dashboard.admin.backend')",
			'return { key: `shared.fromBackend.${code}` }',
		],
	});
	const areas = (key: string) => [...(plan.areasByKey.get(key) ?? [])].sort();

	it('ships at boot what layouts, their components and auth pages name', () => {
		for (const key of [
			'common.save',
			'components.nav.title',
			'components.nav.link',
			'dashboard.login.title',
		]) {
			expect(areas(key), key).toEqual([]);
		}
	});

	it('puts a page’s messages, and its components’, in the page’s area', () => {
		expect(areas('dashboard.admin.title')).toEqual(['dashboard-admin']);
		expect(areas('dashboard.send.title')).toEqual(['dashboard-send']);
	});

	it('puts a message two areas reach in both chunks', () => {
		expect(areas('components.table.head')).toEqual(['dashboard-admin', 'dashboard-send']);
		expect(areas('components.table.cell')).toEqual(['dashboard-admin', 'dashboard-send']);
	});

	it('ships at boot a backend key or prefix, an unnamed key and a key only an orphan names', () => {
		expect(areas('dashboard.admin.backend')).toEqual([]);
		expect(areas('shared.fromBackend.b')).toEqual([]);
		expect(areas('dashboard.admin.unused')).toEqual([]);
		expect(areas('components.orphan.text')).toEqual([]);
		expect(areas('shared.thing')).toEqual([]);
	});

	it('puts a runtime-built namespace in the areas of the files that build it', () => {
		expect(areas('dashboard.send.status.queued')).toEqual(['dashboard-send']);
		expect(areas('shared.adminOnly.kinds.a')).toEqual(['dashboard-admin']);
		expect(areas('dashboard.nav.state.open')).toEqual([]);
	});

	it('treats the shared namespaces like any other: by the reach of the files that name them', () => {
		expect(areas('shared.adminOnly.title')).toEqual(['dashboard-admin']);
		expect(areas('shared.navOnly')).toEqual([]);
	});

	it('routes only the areas that have a chunk', () => {
		expect(plan.routes.map((route) => route.area)).toEqual(['dashboard-admin', 'dashboard-send']);
	});
});

describe('the real catalogs', () => {
	const catalogs = completeCatalogs();
	const en = catalogs.get('en')!;
	const plan = planSourceCatalog(en) as CatalogPlan;
	const splits = new Map(
		[...catalogs].map(([code, catalog]) => [code, splitCatalog(catalog, plan)])
	);

	it('is split at all', () => {
		expect(plan).not.toBeNull();
		expect(plan.routes.map((route) => route.area)).toEqual(
			expect.arrayContaining(['dashboard-admin', 'dashboard-postbox', 'setup'])
		);
	});

	it.each(['en', 'de'])(
		'puts every %s message back together from the boot catalog and the chunks',
		(code) => {
			const split = splits.get(code)!;
			const union = deepMerge({}, split.boot);
			for (const chunk of Object.values(split.areas)) deepMerge(union, chunk);
			expect(union).toEqual(catalogs.get(code));
		}
	);

	it('ships no HTML in a chunk (the build rejects it as the i18n compiler would)', () => {
		for (const split of splits.values()) {
			for (const chunk of Object.values(split.areas)) expect(htmlMessageKeys(chunk)).toEqual([]);
		}
	});

	it('never carries a boot message in a chunk too', () => {
		const boot = new Set(leafKeys(splits.get('en')!.boot));
		for (const [area, chunk] of Object.entries(splits.get('en')!.areas)) {
			expect(
				leafKeys(chunk).filter((key) => boot.has(key)),
				area
			).toEqual([]);
		}
	});

	it('ships the boot namespaces whole at boot', () => {
		const boot = new Set(leafKeys(splits.get('en')!.boot));
		const shared = leafKeys(en).filter((key) =>
			BOOT_NAMESPACES.some((ns) => key === ns || key.startsWith(`${ns}.`))
		);
		expect(shared.length).toBeGreaterThan(200);
		expect(shared.filter((key) => !boot.has(key))).toEqual([]);
	});

	it('ships at boot every key the layouts, shell, auth pages, middleware and plugins name', () => {
		const { appDir } = SOURCE_ROOTS;
		const alwaysOn = [
			...['layouts', 'components/shell', 'pages/auth', 'middleware', 'plugins'].flatMap((dir) =>
				listSourceFiles(join(appDir, dir))
			),
			join(appDir, 'app.vue'),
			join(appDir, 'error.vue'),
		];
		const boot = new Set(leafKeys(splits.get('en')!.boot));
		const named = alwaysOn.flatMap((file) => {
			const refs = keyReferences(en, readFileSync(file, 'utf8'));
			return [...refs.leaves].map((key) => `${file.slice(appDir.length)}: ${key}`);
		});
		// About 170 today; a handful would mean the scan broke.
		expect(named.length).toBeGreaterThan(100);
		expect(named.filter((entry) => !boot.has(entry.split(': ')[1]!))).toEqual([]);
	});

	it('ships every arrival reason the "Why here?" popover renders wherever it renders', () => {
		// The record carries a backend key (`arrival.reason.budget`) and the
		// popover renders it under `postbox.`, so the scan sees these messages only
		// if the popover names each full key.
		const { appDir } = SOURCE_ROOTS;
		const popover = join(appDir, 'components/postbox/PostboxWhyHerePopover.vue');
		const written = new Set(
			['apps/api/convex', 'packages/shared/src']
				.flatMap((dir) => listSourceFiles(join(appDir, '../../..', dir)))
				.filter((file) => !file.endsWith('.test.ts'))
				.flatMap((file) => readFileSync(file, 'utf8').match(/\barrival\.reason\.\w+/g) ?? [])
		);
		const reasonKeys = [...written].map((key) => `postbox.${key}`).sort();
		expect(reasonKeys.length).toBeGreaterThan(10);
		expect(reasonKeys.filter((key) => !leafKeys(en).includes(key))).toEqual([]);

		const named = keyReferences(en, readFileSync(popover, 'utf8')).leaves;
		expect(reasonKeys.filter((key) => !named.has(key))).toEqual([]);

		const graph = buildSourceGraph(SOURCE_ROOTS);
		const pagesDir = join(appDir, 'pages');
		const rendering = new Set(
			listSourceFiles(pagesDir)
				.filter((page) => page.endsWith('.vue') && reachableFrom(graph, [page]).has(popover))
				.map((page) => pageArea(relative(pagesDir, page))?.area ?? null)
		);
		expect(rendering.size).toBeGreaterThan(0);
		const boot = new Set(leafKeys(splits.get('en')!.boot));
		const missing = [...rendering].flatMap((area) => {
			const chunk = new Set(area ? leafKeys(splits.get('en')!.areas[area] ?? {}) : []);
			return reasonKeys
				.filter((key) => !boot.has(key) && !chunk.has(key))
				.map((key) => `${area ?? 'boot'}: ${key}`);
		});
		expect(missing).toEqual([]);
	});

	it('loads the admin console’s copy with the admin console', () => {
		const admin = splits.get('en')!.areas['dashboard-admin']!;
		expect(leafKeys(admin).some((key) => key.startsWith('dashboard.admin.'))).toBe(true);
		expect(areasForPath(plan.routes, '/dashboard/admin/team')).toEqual(['dashboard-admin']);
		expect(areasForPath(plan.routes, '/auth/login')).toEqual([]);
	});

	it('loads the transactional pages’ copy with them, not with the rest of the send area', () => {
		const transactional = splits.get('en')!.areas['dashboard-send-transactional']!;
		const send = splits.get('en')!.areas['dashboard-send']!;
		// The detail pages' copy; the index shares a label with another send page.
		const own = (keys: string[]) =>
			keys.filter((key) => key.startsWith('dashboard.send.transactional.detail.'));
		expect(own(leafKeys(transactional)).length).toBeGreaterThan(0);
		expect(own(leafKeys(send))).toEqual([]);
		expect(areasForPath(plan.routes, '/dashboard/send/transactional/abc/edit')).toEqual([
			'dashboard-send-transactional',
		]);
		expect(areasForPath(plan.routes, '/dashboard/send/emails/abc/edit')).toEqual([
			'dashboard-send',
		]);
	});

	it('keeps the boot catalog well under half of the source catalog', () => {
		const bytes = (value: unknown) => JSON.stringify(value).length;
		expect(bytes(splits.get('en')!.boot)).toBeLessThan(bytes(en) / 2);
	});

	it('keeps the English boot catalog under its byte ceiling', () => {
		// Every screen downloads this before it mounts. A rise past the ceiling
		// usually means a namespace or prefix fell back to boot; find out why
		// before raising it.
		expect(Buffer.byteLength(JSON.stringify(splits.get('en')!.boot), 'utf8')).toBeLessThan(
			BOOT_CATALOG_CEILING
		);
	});
});
