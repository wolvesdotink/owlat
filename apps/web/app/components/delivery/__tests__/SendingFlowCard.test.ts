/** The sending picture with its sentences and the choice of a fallback provider. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { ref } from 'vue';
import { installNuxtStubs, mountDashboardPage, queryResult } from '~/__tests__/a11y';
import { expectFullyLocalized, i18nStubs } from '~/__tests__/i18n';
import {
	resendFallback,
	resendRelay,
	sendingFlow,
	streamOf,
	WARMING,
} from '~/__tests__/sendingFlowFixture';
import type { SendingFlow } from '~/lib/sendingFlow';
import { useFormat } from '~/composables/useFormat';
import SendingFlowCard from '../SendingFlowCard.vue';
import SendingFlowPicture from '../SendingFlow.vue';
import SendingFlowNode from '../SendingFlowNode.vue';
import SendingFlowArrow from '../SendingFlowArrow.vue';
import FallbackProviderChoice from '../FallbackProviderChoice.vue';

const operations = new Map<string, ReturnType<typeof vi.fn>>();
const operation = (name: string) => {
	const run = operations.get(name) ?? vi.fn(async () => ({ ok: true, result: null }));
	operations.set(name, run);
	return run;
};

function mountCard(flow: SendingFlow, props: { compact?: boolean } = {}) {
	installNuxtStubs({
		...i18nStubs,
		useFormat,
		useOrganizationQuery: () => queryResult(flow),
		useBackendOperation: (mutation: FunctionReference<'mutation'>) => ({
			run: operation(getFunctionName(mutation)),
			isLoading: ref(false),
		}),
	});
	return mountDashboardPage(
		{
			components: { SendingFlowCard },
			setup: () => ({ props }),
			template: '<SendingFlowCard v-bind="props" />',
		},
		{
			components: {
				DeliverySendingFlow: SendingFlowPicture,
				DeliverySendingFlowNode: SendingFlowNode,
				DeliverySendingFlowArrow: SendingFlowArrow,
				LazyDeliveryFallbackProviderChoice: FallbackProviderChoice,
			},
			stubs: {
				UiBadge: { template: '<span><slot /></span>' },
				UiButton: { template: '<button type="button"><slot /></button>' },
				UiDisclosure: true,
				UiQueryBoundary: true,
				UiSkeleton: true,
				UiSegmentedControl: {
					props: ['options'],
					template: '<div data-testid="types">{{ options.map((o) => o.label).join() }}</div>',
				},
				NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
			},
		}
	);
}

beforeEach(() => operations.clear());

describe('SendingFlowCard', () => {
	it('draws the waiting email while there is no fallback', () => {
		const wrapper = mountCard(sendingFlow());
		expect(wrapper.find('[data-testid="flow-own-server"]').text()).toContain(
			'430 of 700 sent today'
		);
		expect(wrapper.find('[data-testid="flow-queue"]').text()).toContain('The email waits');
		expect(wrapper.find('[data-testid="flow-fallback"]').exists()).toBe(false);
		expect(wrapper.find('[data-testid="types"]').exists()).toBe(false);
		expectFullyLocalized(wrapper);
	});

	it('draws the fallback provider in its place', () => {
		const wrapper = mountCard(sendingFlow({ fallback: resendFallback() }));
		expect(wrapper.find('[data-testid="flow-fallback"]').text()).toContain('Resend');
		expect(wrapper.find('[data-testid="flow-queue"]').exists()).toBe(false);
		expectFullyLocalized(wrapper);
	});

	it('lets a person pick the message type once they go different ways', () => {
		const flow = sendingFlow();
		flow.streams[0] = streamOf({ messageType: 'transactional', path: 'relay' });
		expect(mountCard(flow).find('[data-testid="types"]').text()).toContain('Campaigns');
	});

	it('leads from the hub to the choice instead of showing it there', () => {
		const wrapper = mountCard(sendingFlow(), { compact: true });
		expect(wrapper.find('a').attributes('href')).toBe('/dashboard/admin/delivery/provider-routing');
		expect(wrapper.find('input[type="radio"]').exists()).toBe(false);
		expect(wrapper.find('[data-testid="flow-held"]').exists()).toBe(false);
	});

	it('says on the hub why a chosen fallback does not take over', () => {
		const ownServer = {
			...WARMING,
			state: 'blocked',
			block: 'unreachable',
			isRelayAllowed: false,
		} as const;
		const flow = sendingFlow({ fallback: resendFallback() }, { ownServer });
		const wrapper = mountCard(flow, { compact: true });
		expect(wrapper.find('[data-testid="flow-held"]').text()).toContain('wait until the server');
		expect(wrapper.find('[data-testid="flow-fallback"]').text()).toContain('Does not take over');
	});
});

describe('the fallback choice', () => {
	const setFallback = 'delivery/fallbackProvider:setFallbackProvider';

	it('sets and removes the provider for every message type at once', async () => {
		const off = mountCard(sendingFlow());
		expect(
			(off.find('[data-testid="fallback-option-none"]').element as HTMLInputElement).checked
		).toBe(true);
		await off.find('[data-testid="fallback-option-resend"]').trigger('change');
		await flushPromises();
		expect(operation(setFallback)).toHaveBeenCalledWith({ providerType: 'resend' });

		const on = mountCard(sendingFlow({ fallback: resendFallback() }));
		await on.find('[data-testid="fallback-option-none"]').trigger('change');
		await flushPromises();
		expect(operation(setFallback)).toHaveBeenLastCalledWith({ providerType: null });
	});

	it('names a message type the choice did not reach, and offers to add it', () => {
		const flow = sendingFlow({ fallback: resendFallback() });
		flow.streams[0] = streamOf({ messageType: 'transactional' });
		const wrapper = mountCard(flow);
		expect(wrapper.find('[data-testid="fallback-exceptions"]').text()).toBe(
			'Transactional: has no fallback.'
		);
		expect(wrapper.find('[data-testid="fallback-extend"]').exists()).toBe(true);
	});

	it('asks to confirm a domain where the provider cannot be asked', async () => {
		const [ready] = resendRelay().domains;
		const wrapper = mountCard(
			sendingFlow(
				{ fallback: resendFallback({ state: 'domain_unconfirmed' }) },
				{
					relays: [resendRelay({ isConfirmable: true, domains: [{ ...ready!, isReady: false }] })],
				}
			)
		);
		await wrapper.find('[data-testid="fallback-domains"] button').trigger('click');
		expect(operation('domains/relayConfirmation:confirmRelayDomain')).toHaveBeenCalledWith({
			domainId: 'd1',
			providerType: 'resend',
			isConfirmed: true,
		});
	});

	it('keeps a chosen provider on the list when its credentials are gone', () => {
		const wrapper = mountCard(
			sendingFlow(
				{ fallback: resendFallback({ state: 'not_connected' }) },
				{ relays: [resendRelay({ isConnected: false })], candidates: [] }
			)
		);
		const option = wrapper.find('[data-testid="fallback-option-resend"]');
		expect((option.element as HTMLInputElement).checked).toBe(true);
		expect(wrapper.text()).toContain('Its credentials are missing on the server.');
	});
});
