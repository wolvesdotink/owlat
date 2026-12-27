import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { installNuxtStubs } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

const answer = vi.fn();

vi.mock('~/lib/auth-client', () => ({
	authClient: {
		useSession: () => ref({ data: null, isPending: false, error: null }),
		signIn: { email: () => answer() },
		twoFactor: { verifyTotp: () => answer(), verifyBackupCode: () => answer() },
		changePassword: () => answer(),
		changeEmail: () => answer(),
	},
}));

const { useAuth } = await import('../useAuth');
const { default: PreferencesChangePassword } =
	await import('~/components/preferences/PreferencesChangePassword.vue');
const { default: PreferencesLoginEmail } =
	await import('~/components/preferences/PreferencesLoginEmail.vue');

const COPY = 'Too many attempts. Wait a few minutes, then try again.';
const showToast = vi.fn();

function authApi() {
	let auth: ReturnType<typeof useAuth> | undefined;
	const Host = defineComponent({
		setup() {
			auth = useAuth();
			return () => h('div');
		},
	});
	mount(Host, { global: { plugins: [createTestI18n()] } });
	return auth!;
}

beforeEach(() => {
	showToast.mockClear();
	installNuxtStubs({ ...i18nStubs, useAuth, useToast: () => ({ showToast }) });
	// BetterAuth's own text, which must never reach the reader.
	answer.mockResolvedValue({ data: null, error: { status: 429, message: 'raw server text' } });
});

describe('an attempt refused for coming too often', () => {
	it('is named on the password and on both kinds of two-factor code', async () => {
		const auth = authApi();
		await expect(auth.signInWithEmail('ada@example.com', 'x')).rejects.toThrow(COPY);
		await expect(auth.completeTwoFactorSignIn({ code: '000000' })).rejects.toThrow(COPY);
		await expect(
			auth.completeTwoFactorSignIn({ code: 'abc', method: 'backup-code' })
		).rejects.toThrow(COPY);
	});

	it.each([
		['password', PreferencesChangePassword, 'a-brand-new-password'],
		['login email', PreferencesLoginEmail, 'new@example.com'],
	])('is named when changing the %s', async (_what, component, value) => {
		const wrapper = mount(component, {
			global: {
				plugins: [createTestI18n()],
				stubs: {
					AuthPasswordInput: {
						props: ['modelValue'],
						emits: ['update:modelValue'],
						template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
					},
					UiInput: {
						props: ['modelValue'],
						emits: ['update:modelValue'],
						template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
					},
					UiButton: { template: '<button><slot /></button>' },
					NuxtLink: true,
				},
			},
		});
		for (const input of wrapper.findAll('input')) await input.setValue(value);
		await wrapper.get('form').trigger('submit');
		await flushPromises();
		expect(showToast).toHaveBeenCalledWith(COPY, 'error');
	});
});
