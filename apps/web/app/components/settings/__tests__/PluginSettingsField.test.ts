/**
 * PluginSettingsField — one schema-rendered plugin settings control.
 *
 * Covers the accessibility wiring (label association, aria-describedby,
 * aria-required, a UiSwitch for booleans), the secret-field behaviour (presence
 * only, saved on its own and never through the form), the per-field
 * reset to the schema default, and SSR-safety (renders to a string with no
 * window/document access).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { renderToString } from '@vue/server-renderer';
import { createSSRApp, h } from 'vue';
import type { PluginSettingsField as Field } from '@owlat/plugin-kit';
import UiSwitch from '@owlat/ui/components/ui/Switch.vue';
import PluginSettingsField from '../PluginSettingsField.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

vi.mock('~/lib/envSetupStepsAsync', () => import('~/__tests__/envSetupStepsStub'));

// `useI18n` is an auto-import in the app; the real one resolves against the
// instance `global.plugins` (and the SSR app below) installs.
beforeEach(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
});

function mountField(field: Field, props: Record<string, unknown> = {}) {
	return mount(PluginSettingsField, {
		props: { field, modelValue: props.modelValue ?? '', ...props },
		global: { plugins: [createTestI18n()], components: { UiSwitch } },
	});
}

describe('PluginSettingsField accessibility', () => {
	it('associates a text field label with its input via for/id', () => {
		const field: Field = { kind: 'string', key: 'endpoint', label: 'Endpoint' };
		const wrapper = mountField(field, { modelValue: 'https://x' });
		const input = wrapper.get('input[type="text"]');
		const label = wrapper.get('label');
		expect(label.attributes('for')).toBe(input.attributes('id'));
		expect((input.element as HTMLInputElement).value).toBe('https://x');
	});

	it('marks a required field with aria-required and a description via aria-describedby', () => {
		const field: Field = {
			kind: 'string',
			key: 'endpoint',
			label: 'Endpoint',
			description: 'The base URL',
			required: true,
		};
		const wrapper = mountField(field);
		const input = wrapper.get('input[type="text"]');
		expect(input.attributes('aria-required')).toBe('true');
		const descId = input.attributes('aria-describedby');
		expect(descId).toBeTruthy();
		expect(wrapper.get(`#${descId}`).text()).toBe('The base URL');
	});

	it('names a secret without pointing a <label for> at a non-labelable element', () => {
		// The presence indicator is a <p>, which is not a labelable form element, so
		// a <label for> aimed at it would compute no accessible name. Like the
		// boolean branch it must be named with aria-labelledby instead.
		const field: Field = {
			kind: 'secret',
			key: 'apiKey',
			envVar: 'PLUGIN_API_KEY',
			label: 'API key',
		};
		const wrapper = mountField(field, { secretSet: false });
		expect(wrapper.find('label').exists()).toBe(false);
		const control = wrapper.get('[role="status"]');
		const labelledBy = control.attributes('aria-labelledby');
		expect(labelledBy).toBeTruthy();
		expect(wrapper.get(`#${labelledBy}`).text()).toContain('API key');
	});

	it('associates the "set this variable" hint with the secret control', () => {
		const field: Field = {
			kind: 'secret',
			key: 'apiKey',
			envVar: 'PLUGIN_API_KEY',
			label: 'API key',
		};
		const wrapper = mountField(field, { secretSet: false });
		const describedBy = wrapper.get('[role="status"]').attributes('aria-describedby');
		expect(describedBy).toBeTruthy();
		const described = (describedBy ?? '')
			.split(' ')
			.map((id) => wrapper.get(`#${id}`).text())
			.join(' ');
		expect(described).toContain('PLUGIN_API_KEY');
	});

	it('renders a boolean as a role=switch button named by its label', () => {
		const field: Field = { kind: 'boolean', key: 'verbose', label: 'Verbose' };
		const wrapper = mountField(field, { modelValue: true });
		const button = wrapper.get('button[role="switch"]');
		expect(button.attributes('aria-checked')).toBe('true');
		const labelledBy = button.attributes('aria-labelledby');
		expect(wrapper.get(`#${labelledBy}`).text()).toBe('Verbose');
	});

	it('passes its id and description through to the one UiSwitch button (#865)', () => {
		const field: Field = {
			kind: 'boolean',
			key: 'verbose',
			label: 'Verbose',
			description: 'Log every request',
		};
		const wrapper = mountField(field, { modelValue: false });
		const switches = wrapper.findAllComponents(UiSwitch);
		expect(switches).toHaveLength(1);
		const button = wrapper.get('button[role="switch"]');
		expect(switches[0]!.element).toBe(button.element);
		expect(button.attributes('id')).toBeTruthy();
		expect(button.attributes('aria-checked')).toBe('false');
		// Named by the visible label, so UiSwitch's own aria-label stays off.
		expect(button.attributes('aria-label')).toBeUndefined();
		expect(wrapper.get(`#${button.attributes('aria-describedby')}`).text()).toBe(
			'Log every request'
		);
	});
});

describe('PluginSettingsField secret handling', () => {
	const secretField: Field = {
		kind: 'secret',
		key: 'apiKey',
		envVar: 'PLUGIN_API_KEY',
		label: 'API key',
	};

	it('keeps the credential out of the form, which stores its values in the database', async () => {
		const wrapper = mountField(secretField, { modelValue: '', secretSet: true });
		expect(wrapper.find('input').exists()).toBe(false);
		expect(wrapper.find('textarea').exists()).toBe(false);
		const setter = wrapper.get('[data-testid="env-setup-steps"]');
		expect(setter.attributes('data-variables')).toBe('PLUGIN_API_KEY');
		await setter.trigger('click');
		expect(wrapper.emitted('secretSaved')).toHaveLength(1);
		expect(wrapper.emitted('update:modelValue')).toBeUndefined();
	});

	it('reports the environment variable as set', () => {
		const wrapper = mountField(secretField, { modelValue: '', secretSet: true });
		expect(wrapper.text()).toContain('Stored on your server');
		expect(wrapper.text()).toContain('PLUGIN_API_KEY');
	});

	it('reports an absent environment variable and names what to set', () => {
		const wrapper = mountField(secretField, { secretSet: false });
		expect(wrapper.text()).toContain('Not set');
		expect(wrapper.text()).toContain('PLUGIN_API_KEY');
	});
});

describe('PluginSettingsField emits', () => {
	it('emits the typed number for a number field', async () => {
		const field: Field = { kind: 'number', key: 'timeout', label: 'Timeout', min: 1, max: 120 };
		const wrapper = mountField(field, { modelValue: 30 });
		const input = wrapper.get('input[type="number"]');
		// Schema numbers permit non-integer values, so the mobile keyboard hint is
		// decimal (a period key), not the integer-only numeric mode.
		expect(input.attributes('inputmode')).toBe('decimal');
		// And step="any" lifts the native step=1 constraint that would otherwise
		// make a fractional value a stepMismatch and block form submission.
		expect(input.attributes('step')).toBe('any');
		await input.setValue('45');
		const emitted = wrapper.emitted('update:modelValue');
		expect(emitted?.at(-1)).toEqual([45]);
	});

	it('toggles a boolean on switch click', async () => {
		const field: Field = { kind: 'boolean', key: 'verbose', label: 'Verbose' };
		const wrapper = mountField(field, { modelValue: false });
		await wrapper.get('button[role="switch"]').trigger('click');
		expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([true]);
	});

	it('toggles a checked boolean off', async () => {
		const field: Field = { kind: 'boolean', key: 'verbose', label: 'Verbose' };
		const wrapper = mountField(field, { modelValue: true });
		await wrapper.get('button[role="switch"]').trigger('click');
		expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]);
	});

	it('does not toggle a disabled boolean', async () => {
		const field: Field = { kind: 'boolean', key: 'verbose', label: 'Verbose' };
		const wrapper = mountField(field, { modelValue: false, disabled: true });
		const button = wrapper.get('button[role="switch"]');
		expect(button.attributes('disabled')).toBeDefined();
		await button.trigger('click');
		expect(wrapper.emitted('update:modelValue')).toBeUndefined();
	});

	it('emits the selected option value', async () => {
		const field: Field = {
			kind: 'select',
			key: 'region',
			label: 'Region',
			options: [
				{ value: 'eu', label: 'EU' },
				{ value: 'us', label: 'US' },
			],
		};
		const wrapper = mountField(field, { modelValue: 'eu' });
		await wrapper.get('select').setValue('us');
		expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual(['us']);
	});
});

describe('PluginSettingsField unset select placeholder', () => {
	const field: Field = {
		kind: 'select',
		key: 'region',
		label: 'Region',
		options: [
			{ value: 'eu', label: 'EU' },
			{ value: 'us', label: 'US' },
		],
	};

	it('shows a disabled "Select…" placeholder when no value is chosen', () => {
		const wrapper = mountField(field, { modelValue: '' });
		const placeholder = wrapper.get('option[value=""]');
		expect(placeholder.text()).toBe('Select…');
		expect(placeholder.attributes('disabled')).toBeDefined();
	});

	it('drops the placeholder once a real value is selected', () => {
		const wrapper = mountField(field, { modelValue: 'us' });
		expect(wrapper.find('option[value=""]').exists()).toBe(false);
	});
});

describe('PluginSettingsField reset to default', () => {
	const timeout: Field = { kind: 'number', key: 'timeout', label: 'Timeout', default: 30 };
	const verbose: Field = { kind: 'boolean', key: 'verbose', label: 'Verbose', default: false };
	const region: Field = {
		kind: 'select',
		key: 'region',
		label: 'Region',
		default: 'eu',
		options: [
			{ value: 'eu', label: 'EU' },
			{ value: 'us', label: 'US' },
		],
	};
	const endpoint: Field = {
		kind: 'string',
		key: 'endpoint',
		label: 'Endpoint',
		default: 'https://api.example.com',
	};

	it.each([
		[timeout, 30],
		[verbose, false],
		[region, 'eu'],
		[endpoint, 'https://api.example.com'],
	] as const)('is quiet at the declared default (%o)', (field, value) => {
		expect(
			mountField(field, { modelValue: value }).find('[data-testid="setting-reset"]').exists()
		).toBe(false);
	});

	it.each([
		[timeout, 60, 30],
		[timeout, '', 30],
		[verbose, true, false],
		[region, 'us', 'eu'],
		[endpoint, 'https://other.example.com', 'https://api.example.com'],
	] as const)('marks %o and resets it to the declared default', async (field, value, fallback) => {
		const wrapper = mountField(field, { modelValue: value });
		const reset = wrapper.get('[data-testid="setting-reset"] button');
		expect(reset.attributes('aria-label')).toBe(`Reset ${field.label} to its default`);
		await reset.trigger('click');
		expect(wrapper.emitted('update:modelValue')).toEqual([[fallback]]);
	});

	it('keeps the reset out of the control name', () => {
		const wrapper = mountField(timeout, { modelValue: 60 });
		expect(wrapper.get('label').find('button').exists()).toBe(false);
		const switchWrapper = mountField(verbose, { modelValue: true });
		const labelledBy = switchWrapper.get('[role="switch"]').attributes('aria-labelledby');
		expect(switchWrapper.get(`#${labelledBy}`).find('button').exists()).toBe(false);
	});

	it('offers no reset without a declared default, or for a secret', () => {
		const retries: Field = { kind: 'number', key: 'retries', label: 'Retries' };
		expect(
			mountField(retries, { modelValue: 3 }).find('[data-testid="setting-reset"]').exists()
		).toBe(false);
		const secret: Field = { kind: 'secret', key: 'apiKey', envVar: 'PLUGIN_API_KEY', label: 'Key' };
		expect(
			mountField(secret, { secretSet: true }).find('[data-testid="setting-reset"]').exists()
		).toBe(false);
	});

	it('holds the reset while the form is saving or resetting', () => {
		const wrapper = mountField(timeout, { modelValue: 60, disabled: true });
		expect(
			wrapper.get('[data-testid="setting-reset"] button').attributes('disabled')
		).toBeDefined();
	});
});

describe('PluginSettingsField SSR', () => {
	it('renders to a string server-side without touching the DOM', async () => {
		const field: Field = {
			kind: 'secret',
			key: 'apiKey',
			envVar: 'PLUGIN_API_KEY',
			label: 'API key',
			description: 'Provider credential',
			required: true,
		};
		const app = createSSRApp({
			render: () => h(PluginSettingsField, { field, modelValue: '', secretSet: true }),
		});
		app.use(createTestI18n());
		const html = await renderToString(app);
		expect(html).toContain('API key');
		expect(html).toContain('PLUGIN_API_KEY');
		// There is no credential input, so nothing to prefill and nothing to leak.
		expect(html).not.toContain('type="password"');
	});
});
