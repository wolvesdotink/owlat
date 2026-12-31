/** What an AI client changed, and taking it back from the settings page. */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { getFunctionName, type FunctionReference } from 'convex/server';
import type { Id } from '@owlat/api/dataModel';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import PreferencesMcpClientChanges from '../PreferencesMcpClientChanges.vue';

const NOW = Date.UTC(2027, 0, 4, 12);
const HOUR_MS = 60 * 60 * 1000;
const run = vi.fn();
const showToast = vi.fn();
const rows = ref<unknown[]>([]);

beforeAll(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useToast', () => ({ showToast }));
	vi.stubGlobal('useConvexQuery', () => ({ data: rows, error: ref(null), refetch: vi.fn() }));
	vi.stubGlobal('useBackendOperation', (operation: FunctionReference<'mutation'>) => ({
		run: (args: unknown) => run(getFunctionName(operation), args),
	}));
});

beforeEach(() => {
	run.mockReset();
	showToast.mockReset();
	rows.value = [
		{ _id: 'op-1', tool: 'archive_threads', threadCount: 3, at: NOW },
		{ _id: 'op-2', tool: 'star_threads', threadCount: 1, at: NOW, undoneAt: NOW, isPartial: false },
	];
});

function mountChanges() {
	return mount(PreferencesMcpClientChanges, {
		props: { clientId: 'client-1' as Id<'mcpClients'>, clientLabel: 'Claude' },
		global: {
			plugins: [createTestI18n()],
			stubs: {
				UiQueryBoundary: true,
				UiButton: {
					emits: ['click'],
					template: '<button @click="$emit(\'click\')"><slot /></button>',
				},
				UiConfirmationDialog: {
					props: ['open', 'title'],
					emits: ['confirm'],
					template:
						'<div v-if="open"><p class="title">{{ title }}</p><button class="confirm" @click="$emit(\'confirm\')" /></div>',
				},
			},
		},
	});
}

function press(wrapper: ReturnType<typeof mountChanges>, label: string) {
	return wrapper
		.findAll('button')
		.find((button) => button.text() === label)!
		.trigger('click');
}

describe('the changes of an AI client', () => {
	it('undoes one change, and says when some of it has changed since', async () => {
		run.mockResolvedValue({ ok: true, result: { restored: 2, total: 3 } });
		const wrapper = mountChanges();
		expect(wrapper.text()).toContain('3 conversations');
		expect(wrapper.text()).toContain('Undone');
		await press(wrapper, 'Undo');
		await flushPromises();
		expect(run).toHaveBeenCalledWith('mcp/undo:undo', { operationId: 'op-1' });
		expect(showToast).toHaveBeenCalledWith('Put back 2 of 3. The rest has changed since.', 'info');
	});

	it('undoes the last hour only after a confirmation', async () => {
		vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
		run.mockResolvedValue({ ok: true, result: undefined });
		const wrapper = mountChanges();
		await press(wrapper, 'Undo the last hour');
		expect(wrapper.get('.title').text()).toBe('Undo what Claude changed in the last hour?');
		expect(run).not.toHaveBeenCalled();
		await wrapper.get('.confirm').trigger('click');
		await flushPromises();
		expect(run).toHaveBeenCalledWith('mcp/undo:undoSince', {
			clientId: 'client-1',
			since: NOW - HOUR_MS,
		});
		vi.useRealTimers();
	});

	it('takes no room while nothing was changed', () => {
		rows.value = [];
		expect(mountChanges().find('section').exists()).toBe(false);
	});
});
