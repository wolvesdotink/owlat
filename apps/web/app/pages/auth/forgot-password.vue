<script setup lang="ts">
import { isValidEmail } from '@owlat/shared';
import { MailIcon } from '@coolicons/vue';
import type { AuthClientError } from '~/utils/authErrorCopy';

const { t } = useI18n();

useHead({ title: () => t('auth.forgotPassword.pageTitle') });

definePageMeta({
	middleware: 'guest',
});

const { forgotPassword } = useAuth();

// Form state
const email = ref('');
const isLoading = ref(false);
const errorMessage = ref('');
const isSuccess = ref(false);

// Field-level validation
const emailError = ref('');

function validateEmail(): boolean {
	if (!email.value) {
		emailError.value = t('auth.validation.emailRequired');
		return false;
	}
	if (!isValidEmail(email.value)) {
		emailError.value = t('auth.validation.emailInvalid');
		return false;
	}
	emailError.value = '';
	return true;
}

async function handleSubmit() {
	errorMessage.value = '';

	if (!validateEmail()) {
		return;
	}

	isLoading.value = true;

	try {
		await forgotPassword(email.value);
		// Always show success to prevent account enumeration
		isSuccess.value = true;
	} catch (error) {
		// Too many requests from this client is refused before the server looks
		// the address up, so saying so reveals nothing. Every other failure still
		// shows success, to prevent account enumeration.
		const cause = error instanceof Error ? (error.cause as AuthClientError | undefined) : undefined;
		if (cause?.status === 429 && error instanceof Error) {
			errorMessage.value = error.message;
		} else {
			isSuccess.value = true;
		}
	} finally {
		isLoading.value = false;
	}
}
</script>

<template>
	<AuthShell>
		<template #title>
			{{ t('auth.forgotPassword.title') }}
			<span class="lp-title-accent">{{ t('auth.forgotPassword.titleAccent') }}</span>
		</template>

		<!-- Success State -->
		<div v-if="isSuccess" class="text-center" role="status">
			<UiIconBox
				:icon="MailIcon"
				size="xl"
				rounded="full"
				class="mx-auto mb-4"
				aria-hidden="true"
			/>
			<h2 class="text-lg font-semibold text-text-primary mb-2">
				{{ t('auth.forgotPassword.successHeading') }}
			</h2>
			<I18nT
				keypath="auth.forgotPassword.successBody"
				tag="p"
				scope="global"
				class="text-text-secondary text-sm mb-6"
			>
				<template #email><strong class="text-text-primary">{{ email }}</strong></template>
			</I18nT>
			<NuxtLink to="/auth/login" class="link font-medium text-sm">
				{{ t('auth.forgotPassword.backToLogin') }}
			</NuxtLink>
		</div>

		<!-- Form State -->
		<template v-else>
			<!-- Error Message: announced, since focus stays on the submit button. -->
			<UiErrorAlert v-if="errorMessage" :message="errorMessage" role="alert" class="mb-6" />

			<p class="text-text-secondary text-sm mb-6">{{ t('auth.forgotPassword.intro') }}</p>

			<form class="space-y-5" @submit.prevent="handleSubmit">
				<UiInput
					id="email"
					v-model="email"
					type="email"
					autocomplete="email"
					:label="t('auth.fields.email')"
					:placeholder="t('auth.fields.emailPlaceholder')"
					:error="emailError"
					@blur="validateEmail"
				/>

				<UiButton type="submit" size="lg" full-width :loading="isLoading">
					{{ isLoading ? t('auth.forgotPassword.submitting') : t('auth.forgotPassword.submit') }}
				</UiButton>
			</form>

			<p class="mt-6 text-center text-text-secondary text-sm">
				<NuxtLink to="/auth/login" class="link font-medium">{{
					t('auth.forgotPassword.backToLogin')
				}}</NuxtLink>
			</p>
		</template>
	</AuthShell>
</template>
