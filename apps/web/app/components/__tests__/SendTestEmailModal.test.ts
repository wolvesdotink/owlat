/**
 * A transactional email's test send starts from the template's example
 * values, so the test reads like a real email without the author typing
 * sample data again; a variable without an example starts empty, as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed, ref, watch } from 'vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import SendTestEmailModal from '../SendTestEmailModal.vue';

vi.mock('@owlat/api', () => ({
	api: {
		workspaces: { settings: { get: 'workspaces.settings.get' } },
		domains: { domains: { listByOrganization: 'domains.domains.listByOrganization' } },
		campaigns: { testSend: { sendTestEmailFromTemplate: 'campaigns.testSend.send' } },
	},
}));

const action = vi.fn(async () => ({ success: true, message: 'Queued' }));

Object.assign(globalThis, {
	...i18nStubs,
	computed,
	ref,
	watch,
	useId: () => 'id',
	useToast: () => ({ showToast: vi.fn() }),
	useConvex: () => ({ action }),
	useOrganizationQuery: (query: string) => ({
		data: ref(
			query === 'domains.domains.listByOrganization'
				? [{ status: 'verified', domain: 'owlat.app' }]
				: { defaultFromEmail: 'hello@owlat.app' }
		),
	}),
});

const stubs = {
	I18nT: { template: '<span />' },
	UiIconBox: { template: '<span />' },
	UiModal: { template: '<div><slot /><slot name="footer" /></div>' },
	UiTooltip: { template: '<span><slot /></span>' },
	UiSpinner: true,
	UiButton: {
		props: ['disabled'],
		emits: ['click'],
		template:
			'<button type="button" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
	},
};

beforeEach(() => action.mockClear());

describe('SendTestEmailModal', () => {
	it('sends the blocks in the editor, and the values set in the preview', async () => {
		const blocks = [{ id: 'b1', type: 'text', content: { html: '<p>Hi {{firstName}}</p>' } }];
		const wrapper = mount(SendTestEmailModal, {
			props: {
				open: false,
				blocks: blocks as never,
				subject: 'Hello',
				previewText: 'Preview line',
				plainTextOverride: '',
				variables: [{ key: 'firstName' }, { key: 'company' }],
				// The preview takes any typed name; the backend refuses `$` and non-ASCII keys.
				variableValues: {
					firstName: 'Kim',
					company: 'Example GmbH',
					'2nd_address': 'Side Street',
					$index: '1',
					größe: 'M',
				},
			},
			global: { plugins: [createTestI18n()], stubs },
		});
		await wrapper.setProps({ open: true });

		await wrapper.get('input[type="email"]').setValue('dev@owlat.app');
		const send = wrapper.findAll('button').find((b) => b.text().includes('Queue test'));
		await send!.trigger('click');

		const [, args] = action.mock.calls[0] as unknown as [string, Record<string, unknown>];
		expect(JSON.parse(args['content'] as string)).toEqual(blocks);
		expect(args).not.toHaveProperty('htmlContent');
		// Left out, the server takes the stored choice; `false` would override it.
		expect(args['isLightOnly']).toBeUndefined();
		expect(args).toMatchObject({
			previewText: 'Preview line',
			plainTextOverride: '',
			sampleData: { firstName: 'Kim', lastName: 'User', email: 'dev@owlat.app' },
		});
		expect(args['dataVariables']).toEqual({
			company: 'Example GmbH',
			'2nd_address': 'Side Street',
		});
	});

	it("sends a transactional email's example values as the test's data variables", async () => {
		const wrapper = mount(SendTestEmailModal, {
			props: {
				open: false,
				blocks: [],
				subject: 'Your order {{orderNumber}}',
				dataVariableSchema: [
					{ key: 'orderNumber', type: 'string', example: 'A-1001' },
					{ key: 'isExpress', type: 'boolean', example: true },
					{ key: 'items', type: 'array', example: [{ name: 'Notebook', quantity: 2 }] },
					{ key: 'giftNote', type: 'string' },
				],
			},
			global: { plugins: [createTestI18n()], stubs },
		});
		await wrapper.setProps({ open: true });

		await wrapper.get('input[type="email"]').setValue('dev@owlat.app');
		const send = wrapper.findAll('button').find((b) => b.text().includes('Queue test'));
		await send!.trigger('click');

		expect(action).toHaveBeenCalledTimes(1);
		expect(action.mock.calls[0]).toEqual([
			'campaigns.testSend.send',
			expect.objectContaining({
				dataVariables: {
					orderNumber: 'A-1001',
					isExpress: 'true',
					items: '[{"name":"Notebook","quantity":2}]',
				},
			}),
		]);
	});

	describe('language', () => {
		async function openWith(props: { languages?: string[]; defaultLanguage?: string }) {
			const wrapper = mount(SendTestEmailModal, {
				props: { open: false, blocks: [], subject: 'Hello', ...props },
				global: { plugins: [createTestI18n()], stubs },
			});
			await wrapper.setProps({ open: true });
			await wrapper.get('input[type="email"]').setValue('dev@owlat.app');
			const send = async () => {
				const button = wrapper.findAll('button').find((b) => b.text().includes('Queue test'));
				await button!.trigger('click');
				return (action.mock.lastCall as unknown as [string, Record<string, unknown>])[1];
			};
			return { wrapper, send };
		}

		it('sends the translation that was picked, and starts at the default again', async () => {
			const { wrapper, send } = await openWith({
				languages: ['de', 'en', 'fr'],
				defaultLanguage: 'de',
			});
			const select = wrapper.get('select');
			expect(select.findAll('option').map((o) => o.text())).toEqual([
				'Default (German (Deutsch))',
				'English',
				'French (Français)',
			]);
			expect((await send())['language']).toBeUndefined();

			await select.setValue('fr');
			expect((await send())['language']).toBe('fr');

			await wrapper.setProps({ open: false });
			await wrapper.setProps({ open: true });
			expect(wrapper.get('select').element.selectedIndex).toBe(0);
		});

		it.each([[undefined], [[]], [['en']]])('is not asked with languages %j', async (languages) => {
			const { wrapper, send } = await openWith({ languages, defaultLanguage: 'en' });
			expect(wrapper.find('select').exists()).toBe(false);
			expect((await send())['language']).toBeUndefined();
		});
	});
});
