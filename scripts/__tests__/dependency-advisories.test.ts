/**
 * Dependency advisory floors for transitive packages the audit gate does not
 * block on.
 *
 * `check-security-audit.ts` fails only on high/critical findings, so a
 * low/moderate advisory can come back with any lockfile refresh and nothing
 * notices. The two packages below are pinned by root overrides instead, and
 * these tests load the exact copy each consumer resolves:
 *
 * - `ip-address` as reached from mail-sync → imapflow → socks. socks only
 *   parses and encodes literal addresses with it (no classifiers, no subnet
 *   checks), and imapflow loads socks only when a `proxy` option is set, which
 *   mail-sync never does. The fixed classifier, subnet and parse-error
 *   behaviour is pinned here together with the encoding socks relies on, so an
 *   upgrade that breaks IPv4/IPv6 proxy connects fails here first.
 * - `dompurify` as reached from apps/web → posthog-js. PostHog only sanitizes
 *   product-tour HTML strings with it (no IN_PLACE, no hooks, no
 *   SAFE_FOR_TEMPLATES). The repository has no DOM that DOMPurify runs
 *   correctly under (happy-dom's node getters defeat it), so the floor is
 *   asserted on the resolved version. The gate also blocks on two of the
 *   advisories this floor clears (GHSA-cg2g-xh64-v4q7, critical;
 *   GHSA-mrv2-3pqr-j5jr, high).
 *
 * The audit gate does block on the dev-server advisory below (GHSA-587h-7wmj-h5pm,
 * high), but only in the networked Security workflow. The floor is asserted
 * on the copy the Nuxt dev server loads, so an override or lockfile change
 * that slides back to a vulnerable release also fails the script tests:
 *
 * - `vite` as reached from apps/web → nuxt → @nuxt/vite-builder. Vite bundles
 *   its own copy of launch-editor for the open-in-editor middleware, so the
 *   fix ships in vite itself (8.3.3 on the 8.3 line).
 *
 * simple-git 3 and its @simple-git/argv-parser 1 have high advisories with no
 * fixed release on those lines. The lockfile check fails the script tests when
 * any package brings either line back, instead of only the Security workflow.
 *
 * The gate blocks on the zod advisory too (GHSA-mrhx-c7xc-m3w5, high).
 * @nuxt/content declares zod 3, which has no fixed release, but handles zod 4
 * collection schemas natively, so a root override gives it the hoisted copy:
 *
 * - every zod copy in bun.lock is 4.6.6 or later;
 * - the copy apps/api imports rejects an oversized capped array before it
 *   parses a single element, which is the fix.
 *
 * The gate blocks on happy-dom too (GHSA-834v-8h66-3h79, high): before 21.0.4
 * its ESM compiler pasted a named import's alias into generated code unchecked,
 * so a page with JavaScript evaluation on could run host code from an invalid
 * import clause. happy-dom is only the vitest DOM of apps/web, packages/ui and
 * packages/email-builder, which never turn evaluation on, but each of them must
 * resolve the fixed release, and that copy must refuse the injected alias while
 * it still binds a valid one.
 *
 * The gate blocks on undici as well (GHSA-xjj6-f33q-929c, high): before 7.30.1
 * its `fetch()` rejected a response with more than five content codings but
 * left the body stream it had already created without an error listener, so a
 * server that then closed early crashed the process. The root override keeps
 * every consumer on one 7.x copy. The floor is asserted on the copies apps/api
 * and Nuxt resolve, and the copy apps/api resolves must survive that response
 * in a child process.
 *
 * The gate blocks on domutils (GHSA-42h4-gpjh-8xhf and
 * GHSA-67qx-9g9r-35qr, high). The fix exists only
 * on 4.x, which dropped `isTag`, so a root override lifts every consumer to it
 * and cheerio cannot come back: all of its selectors call `isTag`.
 * The override is exact because 4.1.2 needs entities 9, which htmlparser2 12
 * cannot use, so the browser would load a second copy of its tables.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));

// Each hop resolves from the previous package, the way the real consumer does.
const mailSyncRequire = createRequire(`${REPOSITORY_ROOT}apps/mail-sync/package.json`);
const imapflowRequire = createRequire(mailSyncRequire.resolve('imapflow/package.json'));
const socksRequire = createRequire(imapflowRequire.resolve('socks'));

const webRequire = createRequire(`${REPOSITORY_ROOT}apps/web/package.json`);
const posthogRequire = createRequire(webRequire.resolve('posthog-js/package.json'));
const nuxtRequire = createRequire(webRequire.resolve('nuxt/package.json'));
const viteBuilderRequire = createRequire(nuxtRequire.resolve('@nuxt/vite-builder/package.json'));

const apiRequire = createRequire(`${REPOSITORY_ROOT}apps/api/package.json`);

const happyDomConsumers = ['apps/web', 'packages/ui', 'packages/email-builder'].map(
	(workspace) => [workspace, createRequire(`${REPOSITORY_ROOT}${workspace}/package.json`)] as const
);

const undiciConsumers = [
	['apps/api', apiRequire],
	['apps/web → nuxt', nuxtRequire],
] as const;

const LOCKFILE = readFileSync(`${REPOSITORY_ROOT}bun.lock`, 'utf8');

function atLeast(version: string, floor: string): boolean {
	const have = version.split('.').map(Number);
	const want = floor.split('.').map(Number);
	for (let i = 0; i < want.length; i++) {
		const a = have[i] ?? 0;
		const b = want[i] ?? 0;
		if (a !== b) return a > b;
	}
	return true;
}

describe('ip-address on the mail-sync socks path', () => {
	it('resolves a release with the classifier, subnet and parser fixes', () => {
		const { version } = socksRequire('ip-address/package.json') as { version: string };
		expect(atLeast(version, '10.7.1'), `ip-address ${version}`).toBe(true);
	});
});

describe('dompurify on the web analytics path', () => {
	it('resolves the release that neutralizes hook-detached IN_PLACE subtrees and scrubs shadow roots', () => {
		const { version } = posthogRequire('dompurify') as { version: string };
		expect(atLeast(version, '3.4.17'), `dompurify ${version}`).toBe(true);
	});
});

describe('dev-server editor launching (GHSA-587h-7wmj-h5pm)', () => {
	it('resolves a vite release with the patched launch-editor middleware', () => {
		const { version } = viteBuilderRequire('vite/package.json') as { version: string };
		expect(atLeast(version, '8.3.3'), `vite ${version}`).toBe(true);
	});
});

describe('simple-git 3 (GHSA-x6jw-m9v5-85vh and three others)', () => {
	it('locks no simple-git 3 or @simple-git/argv-parser 1 copy', () => {
		const vulnerable = [
			...LOCKFILE.matchAll(
				/^\s*"([^"]+)": \["((?:simple-git@3|@simple-git\/argv-parser@1)\.[^"]*)"/gm
			),
		].map(([, path, resolved]) => `${path} → ${resolved}`);
		expect(vulnerable).toEqual([]);
	});
});

describe('zod (GHSA-mrhx-c7xc-m3w5)', () => {
	/** Every zod copy in bun.lock, keyed by install path (`zod`, `better-auth/zod`, ...). */
	function lockedZodCopies(): Map<string, string> {
		const copies = new Map<string, string>();
		for (const [, path, version] of LOCKFILE.matchAll(
			/^\s*"((?:[^"]+\/)?zod)": \["zod@([^"]+)"/gm
		)) {
			copies.set(path!, version!);
		}
		return copies;
	}

	it('locks every zod copy at 4.6.6 or later', () => {
		const copies = lockedZodCopies();
		expect(copies.get('zod')).toBeDefined();
		const vulnerable = [...copies]
			.filter(([, version]) => !atLeast(version, '4.6.6'))
			.map(([path, version]) => `${path}@${version}`);
		expect(vulnerable).toEqual([]);
	});
});

describe('happy-dom (GHSA-834v-8h66-3h79)', () => {
	it.each(happyDomConsumers)('resolves 21.0.4 or later from %s', (_workspace, workspaceRequire) => {
		const { version } = workspaceRequire('happy-dom/package.json') as { version: string };
		expect(atLeast(version, '21.0.4'), `happy-dom ${version}`).toBe(true);
	});
});

describe('domutils (GHSA-42h4-gpjh-8xhf)', () => {
	it('is a fixed release in every lockfile entry', () => {
		const versions = [...LOCKFILE.matchAll(/\["domutils@([\d.]+)"/g)].map((match) => match[1]!);
		expect(versions.length).toBeGreaterThan(0);
		for (const version of versions) {
			expect(atLeast(version, '4.1.0'), `domutils ${version}`).toBe(true);
		}
	});

	it('has no cheerio in the lockfile, whose selectors break on domutils 4', () => {
		expect(LOCKFILE).not.toMatch(/\["cheerio@/);
	});
});

describe('undici (GHSA-xjj6-f33q-929c)', () => {
	/** First fixed release on each line the advisory covers. */
	const FIXED = new Map([
		['6', '6.29.1'],
		['7', '7.30.1'],
		['8', '8.12.2'],
	]);

	it.each(undiciConsumers)('resolves a fixed release from %s', (_consumer, consumerRequire) => {
		const { version } = consumerRequire('undici/package.json') as { version: string };
		const floor = FIXED.get(version.split('.')[0]!);
		expect(floor, `undici ${version} is on a line the floor does not cover`).toBeDefined();
		expect(atLeast(version, floor!), `undici ${version}`).toBe(true);
	});
});
