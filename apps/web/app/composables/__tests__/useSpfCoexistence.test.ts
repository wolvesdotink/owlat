/**
 * The merged-SPF hint of the open domain panel: it is asked for however the
 * panel was opened, and an answer for another panel never shows.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { flushPromises } from '@vue/test-utils';
import type { Id } from '@owlat/api/dataModel';
import type { SpfCoexistenceSuggestion } from '@owlat/shared/spf';
import type { BackendOperationOptions } from '../useBackendOperation';
import { useSpfCoexistence } from '../useSpfCoexistence';

type Outcome = { ok: true; result: SpfCoexistenceSuggestion | null } | { ok: false };
const suggestMergedSpf = vi.fn<(args: { domainId: string }) => Promise<Outcome>>();
const useBackendOperation = vi.fn((_operation: unknown, _options: BackendOperationOptions) => ({
	run: suggestMergedSpf,
}));
vi.stubGlobal('useBackendOperation', useBackendOperation);
vi.stubGlobal('useI18n', () => ({ t: (key: string) => key }));

const HINT = { existing: 'v=spf1 -all', merged: 'v=spf1 ip4:192.0.2.10 -all' };
const id = (value: string) => value as Id<'domains'>;
const row = (value: string, status = 'pending', spf = 'v=spf1 ip4:192.0.2.10 ~all') => ({
	_id: id(value),
	status,
	dnsRecords: { spf: { value: spf } },
});

const scope = effectScope();
afterAll(() => scope.stop());

function setup(expanded: string | null, rows = [row('one'), row('two')]) {
	const expandedDomainId = ref(expanded === null ? null : id(expanded));
	const domains = ref(rows);
	const { spfCoexistence } = scope.run(() =>
		useSpfCoexistence({ expandedDomainId, domains: () => domains.value })
	)!;
	return { expandedDomainId, domains, spfCoexistence };
}

beforeEach(() => {
	suggestMergedSpf.mockReset().mockResolvedValue({ ok: true, result: HINT });
});

describe('useSpfCoexistence', () => {
	it('asks for a panel that a deep link opened before the list loaded', async () => {
		const page = setup('one', []);
		expect(suggestMergedSpf).not.toHaveBeenCalled();
		page.domains.value = [row('one')];
		await flushPromises();
		expect(suggestMergedSpf).toHaveBeenCalledExactlyOnceWith({ domainId: 'one' });
		expect(page.spfCoexistence.value).toEqual(HINT);
	});

	it('does not ask for a closed, verified or SPF-less domain', async () => {
		setup(null);
		setup('one', [row('one', 'verified')]);
		setup('one', [{ ...row('one'), dnsRecords: {} as { spf: { value: string } } }]);
		await flushPromises();
		expect(suggestMergedSpf).not.toHaveBeenCalled();
	});

	it('drops the hint once the domain is verified', async () => {
		const page = setup('one');
		await flushPromises();
		page.domains.value = [row('one', 'verified')];
		await nextTick();
		expect(page.spfCoexistence.value).toBeNull();
	});

	it('does not ask again when a check of the same records lands', async () => {
		const page = setup('one');
		await flushPromises();
		page.domains.value = [row('one', 'failed')];
		await flushPromises();
		expect(suggestMergedSpf).toHaveBeenCalledTimes(1);
		expect(page.spfCoexistence.value).toEqual(HINT);
	});

	it('ignores a slow answer for a panel that is no longer open', async () => {
		let answerOne!: (outcome: Outcome) => void;
		suggestMergedSpf.mockImplementationOnce(() => new Promise((resolve) => (answerOne = resolve)));
		suggestMergedSpf.mockResolvedValueOnce({ ok: true, result: null });
		const page = setup('one');
		page.expandedDomainId.value = id('two');
		await flushPromises();
		answerOne({ ok: true, result: HINT });
		await flushPromises();
		expect(page.spfCoexistence.value).toBeNull();
	});

	it('shows no hint and no error when the lookup failed', async () => {
		suggestMergedSpf.mockResolvedValue({ ok: false });
		const page = setup('one');
		await flushPromises();
		expect(page.spfCoexistence.value).toBeNull();
		const options = useBackendOperation.mock.lastCall![1];
		expect(options).toMatchObject({ type: 'action', announce: false });
		expect(options.onError?.({} as never)).toBe(true);
	});
});
