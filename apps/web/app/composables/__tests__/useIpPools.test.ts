/**
 * Applying sending pools ends when the mail server reports them, not when they
 * are saved: until then the page keeps the saved pools and asks again, and it
 * gives up asking rather than waiting forever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref, type EffectScope } from 'vue';
import type { OutboundIpPools } from '@owlat/shared/outboundIpPools';
import type { ServerSettingsNotice } from '~/composables/useServerSettings';
import { createTestI18n } from '~/__tests__/i18n';

const mocks = vi.hoisted(() => ({ save: vi.fn(), refresh: vi.fn() }));
const notice = ref<ServerSettingsNotice | null>(null);
vi.mock('@owlat/api', () => ({
	api: {
		analytics: { reputationQueries: { getSendingOverview: 'overview' } },
		delivery: { ipPools: { refresh: 'refresh' } },
	},
}));
vi.mock('~/composables/useServerSettings', () => ({
	useServerSettings: () => ({ save: mocks.save, notice, isSaving: ref(false) }),
}));

const { useIpPools } = await import('../useIpPools');

const A = '203.0.113.10';
const B = '203.0.113.11';
const NEW = '203.0.113.12';
const OTHER = '203.0.113.13';
const BEFORE: OutboundIpPools = { transactional: [A], campaign: [B] };
const AFTER: OutboundIpPools = { transactional: [A], campaign: [B, NEW] };

const overview = ref<{ warming: { pools: OutboundIpPools } } | null>(null);
const report = (pools: OutboundIpPools) => {
	overview.value = { warming: { pools } };
};
let scope: EffectScope;
let page: ReturnType<typeof useIpPools>;

function saveEndsWith(kind: ServerSettingsNotice['kind']) {
	mocks.save.mockImplementation(async () => {
		notice.value = { kind, message: kind };
		return kind === 'saved' || kind === 'attention';
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	mocks.save.mockReset();
	mocks.refresh.mockReset().mockResolvedValue({ ok: true, result: null });
	notice.value = null;
	report(BEFORE);
	const i18n = createTestI18n();
	vi.stubGlobal('useI18n', () => i18n.global);
	vi.stubGlobal('useOrganizationQuery', () => ({ data: overview }));
	vi.stubGlobal('useBackendOperation', () => ({ run: mocks.refresh, isLoading: ref(false) }));
	scope = effectScope();
	page = scope.run(() => useIpPools())!;
	page.setPools(NEW, ['campaign']);
});
afterEach(() => {
	scope.stop();
	vi.useRealTimers();
});

describe('useIpPools', () => {
	it('keeps the saved pools until the mail server reports them, then stops asking', async () => {
		saveEndsWith('saved');
		expect(await page.apply()).toBe(true);
		expect(mocks.save).toHaveBeenCalledWith({
			IP_POOLS_TRANSACTIONAL: A,
			IP_POOLS_CAMPAIGN: `${B},${NEW}`,
		});
		expect(page.changes.value).toEqual([]);
		expect(page.current.value).toEqual(AFTER);
		expect(page.settling.value).toBe('waiting');

		await vi.advanceTimersByTimeAsync(10_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);

		report(AFTER);
		await nextTick();
		expect(page.settling.value).toBeNull();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(2);
	});

	it('starts the wait over for a second change, whatever the first was still doing', async () => {
		saveEndsWith('saved');
		await page.apply();
		let answer = (_: unknown) => {};
		mocks.refresh.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		await vi.advanceTimersByTimeAsync(5_000);

		page.setPools(OTHER, ['campaign']);
		await page.apply();
		answer({ ok: true, result: null });
		mocks.refresh.mockClear();
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(24);
	});

	it('stops asking when a second change needs a restart by hand', async () => {
		saveEndsWith('saved');
		await page.apply();
		page.setPools(OTHER, ['campaign']);
		saveEndsWith('attention');
		await page.apply();
		expect(vi.getTimerCount()).toBe(0);
		expect(page.settling.value).toBe('manual');
	});

	it('stops when the page is left during a read', async () => {
		saveEndsWith('saved');
		await page.apply();
		let answer = (_: unknown) => {};
		mocks.refresh.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
		await vi.advanceTimersByTimeAsync(5_000);
		scope.stop();
		answer({ ok: true, result: null });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(mocks.refresh).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('asks nothing when the page is left while saving', async () => {
		let answer = (_: boolean) => {};
		mocks.save.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
		const applied = page.apply();
		notice.value = { kind: 'saved', message: 'saved' };
		scope.stop();
		answer(true);
		await applied;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('gives way when the mail server reports pools someone else saved', async () => {
		saveEndsWith('saved');
		await page.apply();
		const theirs = { transactional: [A], campaign: [B, NEW, OTHER] };
		report(theirs);
		await nextTick();
		expect(page.current.value).toEqual(theirs);
		expect(page.settling.value).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('keeps waiting through the pools it already moved on from', async () => {
		saveEndsWith('saved');
		await page.apply();
		page.setPools(OTHER, ['campaign']);
		await page.apply();
		report(BEFORE);
		await nextTick();
		report(AFTER);
		await nextTick();
		expect(page.settling.value).toBe('waiting');
		expect(page.current.value?.campaign).toEqual([B, NEW, OTHER]);
	});

	it('has nothing to wait for when a change goes back to the reported pools', async () => {
		saveEndsWith('attention');
		await page.apply();
		page.setPools(NEW, []);
		saveEndsWith('saved');
		expect(await page.apply()).toBe(true);
		expect(page.settling.value).toBeNull();
		expect(page.current.value).toEqual(BEFORE);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('forgets an edit once the mail server runs with it', async () => {
		report(AFTER);
		await nextTick();
		report(BEFORE);
		await nextTick();
		expect(page.changes.value).toEqual([]);
	});

	it('says so when the mail server does not come back', async () => {
		saveEndsWith('saved');
		await page.apply();
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(page.settling.value).toBe('late');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not wait for a restart that has to be made by hand', async () => {
		saveEndsWith('attention');
		await page.apply();
		expect(page.settling.value).toBe('manual');
		expect(vi.getTimerCount()).toBe(0);
	});

	it('keeps the edits when they could not be saved', async () => {
		saveEndsWith('error');
		expect(await page.apply()).toBe(false);
		expect(page.changes.value).toHaveLength(1);
		expect(page.settling.value).toBeNull();
	});

	it('does not save pools the mail server would not start with', async () => {
		page.setPools(A, []);
		expect(await page.apply()).toBe(false);
		expect(mocks.save).not.toHaveBeenCalled();
	});
});
