import { describe, it, expect, vi } from 'vitest';
import {
	PostboxOfflineStore,
	reconcileThreadRows,
	OFFLINE_THREADS_CAP,
	OFFLINE_BODIES_CAP,
	OFFLINE_BODY_MAX_BYTES,
	type OfflineKvDriver,
} from '../postboxOfflineStore';
import { ComposerDraftStore, composerDraftKey } from '../composerDraftStore';
import { createTestI18n } from '~/__tests__/i18n';

const NOW = Date.parse('2026-10-22T09:00:00Z');

// The store never translates (it is a pure data layer): the reason writes were
// disabled is a message key the surface showing it runs through `t()`.
const { t } = createTestI18n().global;

/** Minimal in-memory driver standing in for IndexedDB. */
function memoryDriver(): OfflineKvDriver & { map: Map<string, unknown> } {
	const map = new Map<string, unknown>();
	return {
		map,
		async get<T>(key: string) {
			return map.get(key) as T | undefined;
		},
		async set(key, value) {
			// Round-trip through JSON so tests catch anything unserializable, like
			// the real structured-clone boundary would.
			map.set(key, JSON.parse(JSON.stringify(value)));
		},
		async delete(key) {
			map.delete(key);
		},
		async keys() {
			return [...map.keys()];
		},
		async clear() {
			map.clear();
		},
	};
}

/** A driver whose writes always throw a QuotaExceededError. */
function quotaDriver(): OfflineKvDriver {
	const base = memoryDriver();
	return {
		...base,
		async set() {
			throw new DOMException('exceeded', 'QuotaExceededError');
		},
	};
}

const row = (id: string, extra: Record<string, unknown> = {}) => ({ _id: id, ...extra });

// Every store call is namespaced by the active mailbox id.
const MBX = 'mbxA';

describe('PostboxOfflineStore', () => {
	it('round-trips threads and bodies', async () => {
		const store = new PostboxOfflineStore(memoryDriver());
		await store.saveThreads(MBX, 'inbox', [row('a'), row('b')]);
		await store.saveBody(MBX, 'a', '<p>hi</p>');

		expect(await store.loadThreads(MBX, 'inbox')).toEqual([row('a'), row('b')]);
		expect((await store.loadBody(MBX, 'a'))?.srcdoc).toBe('<p>hi</p>');
		expect(await store.loadBody(MBX, 'missing')).toBeNull();
	});

	it("never serves one mailbox's cache to another (namespace isolation)", async () => {
		const store = new PostboxOfflineStore(memoryDriver());
		// Mailbox A caches rows + a body.
		await store.saveThreads('mbxA', 'inbox', [row('secret-a')]);
		await store.saveBody('mbxA', 'msg-a', '<p>A private body</p>');

		// Mailbox B (a different account on the same device) sees nothing of A's.
		expect(await store.loadThreads('mbxB', 'inbox')).toEqual([]);
		expect(await store.loadBody('mbxB', 'msg-a')).toBeNull();

		// B's own cache is independent and does not leak back to A.
		await store.saveThreads('mbxB', 'inbox', [row('b-only')]);
		expect(await store.loadThreads('mbxA', 'inbox')).toEqual([row('secret-a')]);
		expect(await store.loadThreads('mbxB', 'inbox')).toEqual([row('b-only')]);
	});

	it('caps stored threads at OFFLINE_THREADS_CAP', async () => {
		const store = new PostboxOfflineStore(memoryDriver());
		const many = Array.from({ length: OFFLINE_THREADS_CAP + 50 }, (_, i) => row(`r${i}`));
		await store.saveThreads(MBX, 'inbox', many);

		const loaded = await store.loadThreads(MBX, 'inbox');
		expect(loaded).toHaveLength(OFFLINE_THREADS_CAP);
		// Head is kept (newest rows the caller passed first).
		expect(loaded[0]).toEqual(row('r0'));
	});

	it('LRU-caps cached bodies and evicts the least-recently-read', async () => {
		const driver = memoryDriver();
		const store = new PostboxOfflineStore(driver);
		for (let i = 0; i < OFFLINE_BODIES_CAP + 5; i++) {
			await store.saveBody(MBX, `m${i}`, `body-${i}`);
		}
		// The 5 oldest were evicted.
		expect(await store.loadBody(MBX, 'm0')).toBeNull();
		expect(await store.loadBody(MBX, 'm4')).toBeNull();
		expect((await store.loadBody(MBX, 'm5'))?.srcdoc).toBe('body-5');
		// Never keeps more than the cap worth of body entries.
		const bodyKeys = [...driver.map.keys()].filter((k) => k.startsWith('body:'));
		expect(bodyKeys).toHaveLength(OFFLINE_BODIES_CAP);
	});

	it('holds a week of reading, not an afternoon (idea 49 raised the caps)', async () => {
		// The service worker makes a cold OFFLINE start render the app, which is
		// only worth something if there is a real archive behind it. These numbers
		// are the deliverable, so they are pinned rather than derived.
		expect(OFFLINE_THREADS_CAP).toBe(500);
		expect(OFFLINE_BODIES_CAP).toBe(200);
	});

	it('skips a body over OFFLINE_BODY_MAX_BYTES instead of risking the quota', async () => {
		const driver = memoryDriver();
		const store = new PostboxOfflineStore(driver);
		await store.saveBody(MBX, 'small', 'x'.repeat(1000));
		await store.saveBody(MBX, 'huge', 'x'.repeat(OFFLINE_BODY_MAX_BYTES + 1));

		expect(await store.loadBody(MBX, 'huge')).toBeNull();
		// The outlier is skipped, NOT treated as a failure: the small body is
		// still cached, writes stay enabled, and the LRU index is untouched by it.
		expect((await store.loadBody(MBX, 'small'))?.srcdoc).toHaveLength(1000);
		expect(store.writesDisabled).toBe(false);
		expect(await driver.get<string[]>(`body-index:${MBX}`)).toEqual(['small']);
	});

	it('re-reading a body moves it to most-recently-used (survives eviction)', async () => {
		const store = new PostboxOfflineStore(memoryDriver());
		for (let i = 0; i < OFFLINE_BODIES_CAP; i++) await store.saveBody(MBX, `m${i}`, `b${i}`);
		// Re-read/refresh m0 so it is no longer the oldest.
		await store.saveBody(MBX, 'm0', 'b0-fresh');
		// One more insert evicts the now-oldest (m1), not m0.
		await store.saveBody(MBX, 'new', 'bn');
		expect(await store.loadBody(MBX, 'm1')).toBeNull();
		expect((await store.loadBody(MBX, 'm0'))?.srcdoc).toBe('b0-fresh');
	});

	it('clear() wipes every cached row and body (all mailboxes)', async () => {
		const driver = memoryDriver();
		const store = new PostboxOfflineStore(driver);
		await store.saveThreads('mbxA', 'inbox', [row('a')]);
		await store.saveBody('mbxA', 'a', 'x');
		await store.saveThreads('mbxB', 'inbox', [row('b')]);

		await store.clear();

		expect(driver.map.size).toBe(0);
		expect(await store.loadThreads('mbxA', 'inbox')).toEqual([]);
		expect(await store.loadThreads('mbxB', 'inbox')).toEqual([]);
		expect(await store.loadBody('mbxA', 'a')).toBeNull();
	});

	it('clear() keeps composer drafts, which are unsent text and not cache', async () => {
		const driver = memoryDriver();
		const wholeStoreClear = vi.spyOn(driver, 'clear');
		const store = new PostboxOfflineStore(driver);
		const drafts = new ComposerDraftStore(driver);
		const key = composerDraftKey('u1', 'team-reply', 'th1');
		await drafts.write(key, { body: 'unsent', subject: 'Re: hi' }, NOW);
		await store.saveThreads(MBX, 'inbox', [row('a')]);
		await store.saveBody(MBX, 'a', 'x');

		await store.clear();

		expect(wholeStoreClear).not.toHaveBeenCalled();
		expect([...driver.map.keys()]).toEqual([key]);
		expect((await drafts.load('u1', NOW, () => false)).map((d) => d.fields)).toEqual([
			{ body: 'unsent', subject: 'Re: hi' },
		]);
	});

	it('clear() deletes nothing when it cannot tell the drafts apart', async () => {
		const driver = memoryDriver();
		const store = new PostboxOfflineStore(driver);
		await store.saveThreads(MBX, 'inbox', [row('a')]);
		await new ComposerDraftStore(driver).write(
			composerDraftKey('u1', 'chat', 'room1'),
			{ text: 'unsent', attachments: [] },
			NOW
		);
		const before = [...driver.map.keys()];
		driver.keys = async () => {
			throw new Error('IndexedDB unavailable');
		};

		await store.clear();

		expect([...driver.map.keys()]).toEqual(before);
	});

	it('clear() deletes what it can when one delete fails, and keeps the drafts', async () => {
		const driver = memoryDriver();
		const store = new PostboxOfflineStore(driver);
		const key = composerDraftKey('u1', 'chat', 'room1');
		await new ComposerDraftStore(driver).write(key, { text: 'unsent', attachments: [] }, NOW);
		await store.saveThreads(MBX, 'inbox', [row('a')]);
		await store.saveBody(MBX, 'a', 'x');
		const deleteOne = driver.delete.bind(driver);
		driver.delete = async (k) => {
			if (k.startsWith('threads:')) throw new Error('transaction aborted');
			await deleteOne(k);
		};

		await store.clear();

		expect([...driver.map.keys()].sort()).toEqual([key, `threads:${MBX}:inbox`].sort());
	});

	it('disables writes on a quota error without throwing', async () => {
		const store = new PostboxOfflineStore(quotaDriver());
		await expect(store.saveThreads(MBX, 'inbox', [row('a')])).resolves.toBeUndefined();
		expect(store.writesDisabled).toBe(true);
		expect(store.reason).toBe('shared.postboxOfflineStore.outOfStorage');
		expect(t(store.reason!)).toBe('This device is out of storage for offline mail.');
		// Reads still resolve (to empty) rather than throw.
		expect(await store.loadThreads(MBX, 'inbox')).toEqual([]);
	});

	it('stops attempting further writes once disabled', async () => {
		let sets = 0;
		const driver: OfflineKvDriver = {
			async get() {
				return undefined;
			},
			async set() {
				sets++;
				throw new DOMException('exceeded', 'QuotaExceededError');
			},
			async delete() {},
			async keys() {
				return [];
			},
			async clear() {},
		};
		const store = new PostboxOfflineStore(driver);
		await store.saveThreads(MBX, 'inbox', [row('a')]);
		await store.saveBody(MBX, 'a', 'x');
		// Only the first write actually reached the backend; the rest short-circuit.
		expect(sets).toBe(1);
	});
});

describe('reconcileThreadRows', () => {
	it('returns cached rows while the live query is still pending', () => {
		const cached = [row('a'), row('b')];
		expect(reconcileThreadRows(cached, null)).toEqual(cached);
		expect(reconcileThreadRows(cached, undefined)).toEqual(cached);
	});

	it('prefers live rows once they arrive (live is authoritative)', () => {
		const cached = [row('a', { subject: 'stale' }), row('gone')];
		const live = [row('a', { subject: 'fresh' }), row('c')];
		const result = reconcileThreadRows(cached, live);
		// Live content wins for shared ids; cached-only rows are dropped.
		expect(result).toEqual(live);
		// Same row objects: a copy would re-render every row on every push.
		expect(result[1]).toBe(live[1]);
		expect(result.find((r) => r._id === 'gone')).toBeUndefined();
	});

	it('returns an empty list when live is an empty (settled) result', () => {
		expect(reconcileThreadRows([row('a')], [])).toEqual([]);
	});
});
