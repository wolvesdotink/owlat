import { flushPromises, mount } from '@vue/test-utils';
import UiButton from '@owlat/ui/components/ui/Button.vue';
import UiErrorAlert from '@owlat/ui/components/ui/ErrorAlert.vue';
import UiInput from '@owlat/ui/components/ui/Input.vue';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { installNuxtStubs } from '~/__tests__/a11y';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

const requestPasswordReset = vi.fn<(args: unknown) => Promise<unknown>>();

vi.mock('~/lib/auth-client', () => ({
	authClient: {
		useSession: () => ref({ data: null, isPending: false, error: null }),
		requestPasswordReset: (args: unknown) => requestPasswordReset(args),
	},
}));

const { useAuth } = await import('~/composables/useAuth');
const { default: ForgotPasswordPage } = await import('../forgot-password.vue');

async function answerTo(status: number): Promise<string> {
	requestPasswordReset.mockResolvedValue({ data: null, error: { status, message: 'raw' } });
	installNuxtStubs({ ...i18nStubs, useAuth });
	const wrapper = mount(ForgotPasswordPage, {
		global: {
			plugins: [createTestI18n()],
			components: { UiButton, UiErrorAlert, UiInput },
			stubs: {
				AuthShell: { template: '<div><slot name="title" /><slot /></div>' },
				UiIconBox: true,
				NuxtLink: true,
			},
		},
	});
	await wrapper.get('input').setValue('ada@example.com');
	await wrapper.get('form').trigger('submit');
	await flushPromises();
	return wrapper.text();
}

describe('forgot password answer', () => {
	it('says the request was refused when this client asked too often', async () => {
		const text = await answerTo(429);
		expect(text).toContain('Too many attempts');
		expect(text).not.toContain('Check your email');
	});

	it('answers any other failure like a sent mail', async () => {
		const text = await answerTo(500);
		expect(text).toContain('Check your email');
	});
});
