/**
 * The pools under review can change while the dialog is open or between two
 * openings. What it offers to publish and to apply has to follow them.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import type { PoolProblem } from '~/utils/ipPools';
import IpPoolReviewDialog from '../IpPoolReviewDialog.vue';

const A = '203.0.113.10';
const B = '203.0.113.11';
const C = '203.0.113.12';

const pending: { addresses: string[]; answer: () => void }[] = [];
const checkSpf = vi.fn(
	({ addresses }: { addresses: string[] }) =>
		new Promise((resolve) => {
			const record = `v=spf1 ${addresses.map((ip) => `ip4:${ip}`).join(' ')} ~all`;
			const result = { status: 'missing', domain: 'bounces.example.com', record, replaces: true };
			pending.push({ addresses, answer: () => resolve({ ok: true, result }) });
		})
);
vi.mock('@owlat/api', () => ({ api: { delivery: { ipPools: { checkSpf: 'checkSpf' } } } }));
vi.stubGlobal('useI18n', i18nStubs.useI18n);
vi.stubGlobal('useBackendOperation', () => ({ run: checkSpf, isLoading: ref(false) }));
vi.stubGlobal('useCopyToClipboard', () => ({ copy: vi.fn(), isCopied: () => false }));

function open(campaign: string[], problems: PoolProblem[] = []) {
	return mount(IpPoolReviewDialog, {
		props: {
			open: true,
			changes: [{ ip: B, pools: ['campaign'], change: 'added' }],
			pools: { transactional: [A], campaign },
			problems,
			isSaving: false,
			notice: null,
			canSave: true,
		},
		global: {
			plugins: [createTestI18n()],
			stubs: {
				UiModal: { template: '<div><slot /><slot name="footer" /></div>' },
				UiButton: {
					props: ['disabled'],
					template: '<button :disabled="disabled"><slot /></button>',
				},
			},
		},
	});
}
const record = (wrapper: ReturnType<typeof open>) =>
	wrapper.find('[data-testid="ip-pool-review-spf"] code');
const applyButton = (wrapper: ReturnType<typeof open>) =>
	wrapper.get('[data-testid="ip-pool-apply"]').attributes('disabled');

beforeEach(() => {
	pending.length = 0;
	checkSpf.mockClear();
});

describe('IpPoolReviewDialog', () => {
	it('drops a slow SPF answer for an earlier set of addresses', async () => {
		const wrapper = open([B]);
		await wrapper.setProps({ open: false });
		await wrapper.setProps({ open: true, pools: { transactional: [A], campaign: [B, C] } });
		pending[1]!.answer();
		await flushPromises();
		pending[0]!.answer();
		await flushPromises();
		expect(record(wrapper).text()).toContain(C);
	});

	it('looks the record up again when the pools change under it, and only then', async () => {
		const wrapper = open([B]);
		pending[0]!.answer();
		await flushPromises();
		await wrapper.setProps({ pools: { transactional: [A], campaign: [B] } });
		expect(checkSpf).toHaveBeenCalledTimes(1);
		await wrapper.setProps({ pools: { transactional: [A], campaign: [B, C] } });
		expect(record(wrapper).exists()).toBe(false);
		expect(pending[1]!.addresses).toEqual([A, B, C]);
	});

	it('says why pools cannot be applied, and does not offer to', async () => {
		const wrapper = open([B]);
		expect(applyButton(wrapper)).toBeUndefined();
		await wrapper.setProps({ problems: [{ pool: 'campaign', reason: 'ipv4' }] });
		expect(wrapper.get('[role="alert"]').text()).toContain('Campaigns have only IPv6');
		expect(applyButton(wrapper)).toBeDefined();
	});
});
