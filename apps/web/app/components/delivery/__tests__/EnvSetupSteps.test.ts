/**
 * The shared "this needs an environment variable" block: a form that saves it
 * through the server, the exact `.env` lines and `owlat` commands one click
 * away, a poll while the server has not seen the value, and a flip to
 * "Connected" once it has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config, flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import UiDisclosure from '@owlat/ui/components/ui/Disclosure.vue';
import UiInput from '@owlat/ui/components/ui/Input.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { onDesktop } from '~/__tests__/desktopRuntimeFixture';
import EnvSetupSteps from '../EnvSetupSteps.vue';
import TransportCanSendCard from '../TransportCanSendCard.vue';

// The page loads it lazily; here it is there at once.
vi.mock('~/lib/envSetupStepsAsync', () => import('~/components/delivery/EnvSetupSteps.vue'));

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('~/lib/csrfFetch', () => ({ apiFetch }));

const copy = vi.fn();
Object.assign(globalThis, {
	useI18n: i18nStubs.useI18n,
	useCopyToClipboard: () => ({ copy, isCopied: () => false }),
});
config.global.plugins = [...(config.global.plugins ?? []), createTestI18n()];

const global = {
	components: { UiDisclosure, UiInput, DeliveryEnvSetupSteps: EnvSetupSteps },
	stubs: {
		UiCard: { template: '<section><slot /></section>' },
		UiIconBox: true,
		UiSelect: true,
		UiErrorAlert: { props: ['message'], template: '<p role="alert">{{ message }}</p>' },
		UiButton: {
			emits: ['click'],
			template: '<button type="button" @click="$emit(\'click\')"><slot /></button>',
		},
	},
};

beforeEach(() => {
	vi.useFakeTimers();
	copy.mockClear();
	apiFetch.mockReset().mockResolvedValue({ ok: true, live: true });
});

afterEach(() => {
	vi.useRealTimers();
});

type Props = InstanceType<typeof EnvSetupSteps>['$props'];
function mountSteps(props: Props) {
	return mount(EnvSetupSteps, { props, global });
}
type Wrapper = ReturnType<typeof mountSteps>;

const el = (wrapper: Wrapper, id: string) => wrapper.find(`[data-testid="${id}"]`);
const openEnv = (wrapper: Wrapper) =>
	wrapper.find('[data-testid="env-setup-env-toggle"] button').trigger('click');
async function saveWith(wrapper: Wrapper, ...values: string[]) {
	const inputs = wrapper.findAll('input');
	for (const [index, value] of values.entries()) await inputs[index]!.setValue(value);
	await el(wrapper, 'env-setup-save').trigger('click');
	await flushPromises();
}

describe('EnvSetupSteps form', () => {
	it('saves what was typed, asks the page to look again and forgets the value', async () => {
		const wrapper = mountSteps({ variables: ['MANDRILL_WEBHOOK_KEY'], connected: false });
		expect(wrapper.find('input').attributes('type')).toBe('password');
		await saveWith(wrapper, ' key-123 ');
		expect(apiFetch).toHaveBeenCalledWith('/api/system/server-settings', {
			method: 'POST',
			body: { values: { MANDRILL_WEBHOOK_KEY: 'key-123' } },
		});
		expect(wrapper.emitted('refresh')).toHaveLength(1);
		expect(el(wrapper, 'server-settings-notice').text()).toContain('Saved');
		expect(wrapper.find('input').element.value).toBe('');
		wrapper.unmount();
	});

	it('sends nothing while a value is missing', async () => {
		const wrapper = mountSteps({
			variables: ['POSTHOG_API_KEY', 'POSTHOG_HOST'],
			connected: false,
		});
		await saveWith(wrapper, 'phc_1');
		expect(apiFetch).not.toHaveBeenCalled();
		expect(wrapper.text()).toContain('Enter a value.');
		wrapper.unmount();
	});

	it('asks for a provider’s credentials with that provider’s own form', async () => {
		const wrapper = mountSteps({
			variables: ['MANDRILL_API_KEY'],
			kind: 'mandrill',
			connected: false,
		});
		await vi.dynamicImportSettled();
		await saveWith(wrapper, 'md-key');
		expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/api/system/server-settings', {
			method: 'POST',
			body: { values: { MANDRILL_API_KEY: 'md-key' } },
		});
		wrapper.unmount();
	});

	it('does not save a key the provider refused, and never shows it', async () => {
		apiFetch.mockResolvedValue({ ok: false, message: 'Resend rejected re_secret_1' });
		const wrapper = mountSteps({
			variables: ['RESEND_API_KEY'],
			kind: 'resend',
			connected: false,
		});
		await vi.dynamicImportSettled();
		await saveWith(wrapper, 're_secret_1');
		expect(apiFetch).toHaveBeenCalledTimes(1);
		expect(apiFetch.mock.calls[0]?.[0]).toBe('/api/delivery/validate-transport');
		expect(wrapper.text()).toContain('Resend rejected');
		expect(wrapper.text()).not.toContain('re_secret_1');
		wrapper.unmount();
	});

	it('opens the .env way when this server cannot be changed from here', async () => {
		apiFetch.mockResolvedValue({ ok: false, reason: 'unavailable', detail: 'fetch failed' });
		const wrapper = mountSteps({ variables: ['MANDRILL_WEBHOOK_KEY'], connected: false });
		expect(el(wrapper, 'env-setup-env').exists()).toBe(false);
		await saveWith(wrapper, 'key-123');
		expect(el(wrapper, 'env-setup-env').text()).toBe('MANDRILL_WEBHOOK_KEY=');
		expect(wrapper.emitted('refresh')).toBeUndefined();
		wrapper.unmount();
	});

	it('says when a saved value still needs owlat apply', async () => {
		apiFetch.mockResolvedValue({ ok: true, live: true, mtaPending: true });
		const wrapper = mountSteps({
			variables: ['EHLO_HOSTNAMES'],
			values: { EHLO_HOSTNAMES: '{}' },
			connected: false,
			awaitConnection: false,
		});
		expect(wrapper.find('input').exists()).toBe(false);
		await saveWith(wrapper);
		expect(el(wrapper, 'server-settings-notice').text()).toContain('owlat apply');
		wrapper.unmount();
	});

	it('replaces and removes a value that is already set', async () => {
		const wrapper = mountSteps({
			variables: ['MTA_DMARC_RUA'],
			connected: true,
			replaceable: true,
			removable: true,
		});
		expect(wrapper.find('input').exists()).toBe(false);
		await el(wrapper, 'env-setup-replace').trigger('click');
		await saveWith(wrapper, 'dmarc@example.com');
		expect(wrapper.find('input').exists()).toBe(false);
		expect(el(wrapper, 'server-settings-notice').text()).toContain('Saved');

		await el(wrapper, 'env-setup-remove').trigger('click');
		await flushPromises();
		expect(apiFetch).toHaveBeenLastCalledWith('/api/system/server-settings', {
			method: 'POST',
			body: { values: { MTA_DMARC_RUA: '' } },
		});
		wrapper.unmount();
	});

	it('shows only the .env way for an installer-owned variable, and in the desktop app', () => {
		const owned = mountSteps({ variables: ['MTA_API_URL'], connected: false });
		expect(owned.find('input').exists()).toBe(false);
		expect(el(owned, 'env-setup-env').text()).toBe('MTA_API_URL=');
		owned.unmount();

		onDesktop();
		const desktop = mountSteps({ variables: ['MANDRILL_API_KEY'], connected: false });
		expect(desktop.find('input').exists()).toBe(false);
		expect(el(desktop, 'env-setup-env').exists()).toBe(true);
		desktop.unmount();
	});
});

describe('EnvSetupSteps .env way', () => {
	it('hands over the .env lines and the owlat commands, names only', async () => {
		const wrapper = mountSteps({
			variables: ['AWS_SES_REGION', 'AWS_SES_ACCESS_KEY_ID'],
			connected: false,
		});
		await openEnv(wrapper);
		expect(el(wrapper, 'env-setup-env').text()).toBe('AWS_SES_REGION=\nAWS_SES_ACCESS_KEY_ID=');
		expect(el(wrapper, 'env-setup-cli').text()).toBe(
			'owlat env AWS_SES_REGION <value>\nowlat env AWS_SES_ACCESS_KEY_ID <value>\nowlat apply'
		);
		expect(el(wrapper, 'env-setup-waiting').exists()).toBe(true);
		wrapper.unmount();
	});

	it('fills in a value the page built, and does not wait when it cannot tell', async () => {
		const value = '{"203.0.113.11":"mail2.example.com"}';
		const wrapper = mountSteps({
			variables: ['EHLO_HOSTNAMES'],
			values: { EHLO_HOSTNAMES: value },
			connected: false,
			awaitConnection: false,
		});
		await openEnv(wrapper);
		expect(el(wrapper, 'env-setup-env').text()).toBe(`EHLO_HOSTNAMES=${value}`);
		expect(el(wrapper, 'env-setup-cli').text()).toBe(
			`owlat env EHLO_HOSTNAMES '${value}'\nowlat apply`
		);
		expect(el(wrapper, 'env-setup-waiting').exists()).toBe(false);
		vi.advanceTimersByTime(60_000);
		await nextTick();
		expect(wrapper.emitted('refresh')).toBeUndefined();
		wrapper.unmount();
	});

	it('copies exactly what it shows', async () => {
		const wrapper = mountSteps({ variables: ['MANDRILL_API_KEY'], connected: false });
		await openEnv(wrapper);
		await el(wrapper, 'env-setup-copy-env').trigger('click');
		await el(wrapper, 'env-setup-copy-cli').trigger('click');
		expect(copy).toHaveBeenNthCalledWith(1, 'MANDRILL_API_KEY=', 'env-setup-env');
		expect(copy).toHaveBeenNthCalledWith(
			2,
			'owlat env MANDRILL_API_KEY <value>\nowlat apply',
			'env-setup-cli'
		);
		wrapper.unmount();
	});

	it('asks the page to look again while waiting, and on "Check now"', async () => {
		const wrapper = mountSteps({ variables: ['MANDRILL_API_KEY'], connected: false });
		expect(wrapper.emitted('refresh')).toBeUndefined();
		vi.advanceTimersByTime(5_000);
		expect(wrapper.emitted('refresh')).toHaveLength(1);
		vi.advanceTimersByTime(10_000);
		expect(wrapper.emitted('refresh')).toHaveLength(3);
		await openEnv(wrapper);
		await el(wrapper, 'env-setup-check-now').trigger('click');
		expect(wrapper.emitted('refresh')).toHaveLength(4);
		wrapper.unmount();
	});

	it('flips to "Connected" and stops polling once the server sees the value', async () => {
		const wrapper = mountSteps({ variables: ['MANDRILL_API_KEY'], connected: false });
		await wrapper.setProps({ connected: true });
		expect(el(wrapper, 'env-setup-connected').text()).toBe('Connected');
		expect(el(wrapper, 'env-setup-form').exists()).toBe(false);
		vi.advanceTimersByTime(30_000);
		expect(wrapper.emitted('refresh')).toBeUndefined();
		wrapper.unmount();
	});

	it('stops polling when it goes away', () => {
		const wrapper = mountSteps({ variables: ['MANDRILL_API_KEY'], connected: false });
		wrapper.unmount();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('TransportCanSendCard', () => {
	function mountCard(props: { canSend: boolean; missingEnv: readonly string[]; kind?: string }) {
		return mount(TransportCanSendCard, { props, global });
	}

	it('asks for the missing values when the instance cannot send', () => {
		const wrapper = mountCard({ canSend: false, missingEnv: ['AWS_SES_REGION'], kind: 'ses' });
		expect(wrapper.text()).toContain('This instance cannot send email');
		// The two keys the server already has are not asked for again.
		expect(wrapper.findAll('input')).toHaveLength(1);
		wrapper.unmount();
	});

	it('leaves picking a provider to the editor on the same page', () => {
		const wrapper = mountCard({ canSend: false, missingEnv: ['EMAIL_PROVIDER'] });
		expect(wrapper.find('input').exists()).toBe(false);
		expect(wrapper.find('[data-testid="env-setup-env"]').exists()).toBe(false);
		expect(wrapper.find('[data-testid="env-setup-env-toggle"]').exists()).toBe(true);
		wrapper.unmount();
	});

	it('says "Connected" when the status it was waiting on flips', async () => {
		const wrapper = mountCard({ canSend: false, missingEnv: ['RESEND_API_KEY'] });
		vi.advanceTimersByTime(5_000);
		expect(wrapper.emitted('refresh')).toHaveLength(1);
		await wrapper.setProps({ canSend: true, missingEnv: [] });
		await nextTick();
		expect(wrapper.text()).toContain('This instance can send email');
		expect(wrapper.find('[data-testid="env-setup-connected"]').text()).toContain('Connected');
		wrapper.unmount();
	});

	it('does not congratulate a deployment that was healthy all along', () => {
		const wrapper = mountCard({ canSend: true, missingEnv: [] });
		expect(wrapper.find('[data-testid="env-setup-steps"]').exists()).toBe(false);
		wrapper.unmount();
	});
});
