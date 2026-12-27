/** The outgoing mail page: what each email waits for, and where its row leads. */
import { describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import {
	installNuxtStubs,
	mountDashboardPage,
	paginatedResult,
	queryResult,
} from '~/__tests__/a11y';
import { expectFullyLocalized, i18nStubs } from '~/__tests__/i18n';
import { useFormat } from '~/composables/useFormat';
import OutgoingMailRow from '~/components/delivery/OutgoingMailRow.vue';
import SendStatusBadge from '~/components/dashboard/SendStatusBadge.vue';
import QueryBoundary from '~/components/ui/QueryBoundary.vue';
import OutgoingPage from '../outgoing.vue';

type Row = InstanceType<typeof OutgoingMailRow>['$props']['row'];
const row = (overrides: Partial<Row> = {}): Row => ({
	id: 's1',
	kind: 'campaign',
	recipient: 'ada@example.com',
	subject: 'Hello',
	status: 'queued',
	state: {
		stage: 'waiting',
		providerType: null,
		fallbackReason: null,
		waiting: { reason: 'routing_policy', since: 1, nextAttemptAt: null, providerType: null },
		deadlineAt: null,
	},
	queuedAt: 1,
	errorCode: null,
	bounceType: null,
	target: { kind: 'campaign', campaignId: 'c1' },
	...overrides,
});

const read = vi.fn();
function mountPage(rows: Row[], overrides: Record<string, unknown> = {}) {
	installNuxtStubs({
		...i18nStubs,
		useFormat,
		useOrganizationQuery: () =>
			queryResult({
				queued: { count: 99, isCapped: true },
				failed: { count: 2, isCapped: false },
				bounced: { count: 0, isCapped: false },
			}),
		useOrganizationPaginatedQuery: (_query: unknown, args: () => unknown) => {
			read.mockImplementation(args);
			return { ...paginatedResult(rows), ...overrides };
		},
	});
	return mountDashboardPage(OutgoingPage, {
		components: {
			DeliveryOutgoingMailRow: OutgoingMailRow,
			DashboardSendStatusBadge: SendStatusBadge,
			UiQueryBoundary: QueryBoundary,
		},
		stubs: {
			UiPageHeader: { props: ['title'], template: '<h1>{{ title }}</h1>' },
			UiBadge: { template: '<span><slot /></span>' },
			UiButton: { template: '<button type="button"><slot /></button>' },
			UiErrorState: true,
			UiErrorAlert: { template: '<div data-testid="read-failed" />' },
			UiEmptyState: { props: ['title'], template: '<p data-testid="empty">{{ title }}</p>' },
			UiSegmentedControl: {
				props: ['options', 'modelValue'],
				emits: ['update:modelValue'],
				template:
					'<div><button v-for="o in options" :key="o.value" :data-value="o.value" @click="$emit(\'update:modelValue\', o.value)">{{ o.label }}</button></div>',
			},
			NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
		},
	});
}

describe('the outgoing mail page', () => {
	it('says what an email waits for and leads to it', () => {
		const wrapper = mountPage([row()]);
		const item = wrapper.find('[data-testid="outgoing-row"]');
		expect(item.text()).toContain('Waiting for room at your own mail server');
		expect(item.find('a').attributes('href')).toBe('/dashboard/campaigns/c1/sends/s1');
		expect(wrapper.find('[data-value="queued"]').text()).toBe('Not sent yet 99+');
		expect(wrapper.find('[data-value="failed"]').text()).toBe('Failed 2');
		expectFullyLocalized(wrapper);
	});

	it('names the reason of a failed and of a bounced email', () => {
		const ended = { ...row().state, waiting: null };
		const text = mountPage([
			row({ status: 'failed', errorCode: 'no_such_code', state: { ...ended, stage: 'failed' } }),
			row({
				id: 's2',
				status: 'bounced',
				bounceType: 'hard',
				state: { ...ended, stage: 'bounced' },
			}),
		])
			.findAll('[data-testid="outgoing-row"]')
			.map((item) => item.text());
		expect(text[0]).toContain('Failed');
		expect(text[1]).toContain('Bounced');
		expect(text[0]).not.toContain('undefined');
	});

	it.each([
		[
			{ kind: 'transactional', transactionalEmailId: 't1' },
			'/dashboard/send/transactional/t1/sends/s1',
		],
		[{ kind: 'automation', automationId: 'a1' }, '/dashboard/automations/a1'],
		[{ kind: 'inbox', threadId: 'i1' }, '/dashboard/inbox/i1'],
	] as const)('leads to where %o is shown', (target, href) => {
		expect(
			mountPage([row({ target })])
				.find('a')
				.attributes('href')
		).toBe(href);
	});

	it('shows a row without a link when what it belongs to is gone', () => {
		const wrapper = mountPage([row({ target: null })]);
		expect(wrapper.find('[data-testid="outgoing-row"] a').exists()).toBe(false);
	});

	it('reads the chosen state and kind', async () => {
		const wrapper = mountPage([]);
		expect(read()).toEqual({ source: 'campaign', status: 'queued' });
		await wrapper.find('[data-value="all"]').trigger('click');
		await wrapper.find('[data-value="single"]').trigger('click');
		await nextTick();
		expect(read()).toEqual({ source: 'single' });
	});

	it('does not say that nothing waits when the read failed', () => {
		expect(mountPage([]).find('[data-testid="empty"]').text()).toBe('Nothing is waiting');
		const failed = mountPage([], { error: ref(new Error('down')) });
		expect(failed.find('[data-testid="empty"]').exists()).toBe(false);
	});
});
