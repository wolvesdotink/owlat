<script setup lang="ts">
import {
	CheckIcon,
	CircleWarningIcon,
	PaperPlaneIcon,
	RobotIcon,
	SettingsIcon,
	Slider1Icon,
	UsersIcon,
} from '@coolicons/vue';
import { SpinnerIcon } from '@owlat/ui/icons/SpinnerIcon';
import {
	API_ACCESS_GROUPS,
	API_KEY_PURPOSE_SCOPES,
	grantedAccess,
	type ApiKeyPurpose,
} from '~/lib/apiKeyAccess';

const props = defineProps<{
	open: boolean;
	isCreating: boolean;
	/** The create error, shown beside the submit button. */
	error: string | null;
	/** The page's draft; the inputs write into it in place. */
	form: { name: string; scopes: string[] };
}>();

const emit = defineEmits<{ close: []; submit: [] }>();

const { t } = useI18n();
const base = 'dashboard.admin.team.api.index';

const PURPOSES = [
	{ value: 'agent', icon: RobotIcon },
	{ value: 'manage', icon: SettingsIcon },
	{ value: 'send', icon: PaperPlaneIcon },
	{ value: 'contacts', icon: UsersIcon },
	{ value: 'custom', icon: Slider1Icon },
] as const;

// Nothing is preselected: what a key may do is always the operator's decision.
const purpose = ref<ApiKeyPurpose | null>(null);
watch(
	() => props.open,
	(open) => {
		if (open) purpose.value = null;
	}
);

function choose(next: ApiKeyPurpose) {
	purpose.value = next;
	// Custom keeps the scopes chosen so far, as a start to adjust from.
	if (next !== 'custom') props.form.scopes = [...API_KEY_PURPOSE_SCOPES[next]];
}

const purposeInputs = ref<HTMLInputElement[]>([]);

/** The button goes away with the summary, so focus moves to the choice it made. */
async function adjust() {
	choose('custom');
	await nextTick();
	purposeInputs.value.find((input) => input.value === 'custom')?.focus();
}

const granted = computed(() =>
	grantedAccess(props.form.scopes).map((row) => ({
		key: row.key,
		area: t(`${base}.form.areas.${row.key}.label`),
		verbs: row.scopes.map(({ verb }) => t(`${base}.form.verbs.${verb}`)).join(', '),
	}))
);
</script>

<template>
	<UiModal
		:open="open"
		:title="t('dashboard.admin.team.api.index.createKey')"
		size="lg"
		:closable="!isCreating"
		:persistent="isCreating"
		@update:open="
			(v) => {
				if (!v) emit('close');
			}
		"
	>
		<form class="space-y-6" @submit.prevent="emit('submit')">
			<div>
				<label for="key-name" class="label">
					{{ t('common.name') }} <span class="text-error" aria-hidden="true">*</span>
				</label>
				<input
					id="key-name"
					v-model="form.name"
					type="text"
					:placeholder="t('dashboard.admin.team.api.index.form.namePlaceholder')"
					class="input"
					aria-required="true"
					:disabled="isCreating"
				/>
			</div>

			<fieldset :disabled="isCreating">
				<legend class="label">
					{{ t('dashboard.admin.team.api.index.form.purposeLabel') }}
					<span class="text-error" aria-hidden="true">*</span>
				</legend>
				<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<label
						v-for="option in PURPOSES"
						:key="option.value"
						class="rounded-xl border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand"
						:class="[
							purpose === option.value
								? 'border-brand bg-brand/10'
								: 'border-border-subtle hover:border-border-default',
							isCreating ? 'cursor-not-allowed opacity-70' : 'cursor-pointer',
						]"
					>
						<input
							ref="purposeInputs"
							type="radio"
							name="key-purpose"
							class="sr-only"
							:value="option.value"
							:checked="purpose === option.value"
							@change="choose(option.value)"
						/>
						<span class="mb-1 flex items-center gap-2">
							<component
								:is="option.icon"
								class="h-4 w-4 shrink-0 text-text-secondary"
								aria-hidden="true"
							/>
							<span class="text-sm font-medium text-text-primary">{{
								t(`${base}.form.purposes.${option.value}.label`)
							}}</span>
							<CheckIcon
								v-if="purpose === option.value"
								class="ml-auto h-4 w-4 shrink-0 text-brand"
								aria-hidden="true"
							/>
						</span>
						<span class="block text-xs text-text-secondary">{{
							t(`${base}.form.purposes.${option.value}.description`)
						}}</span>
					</label>
				</div>
			</fieldset>

			<!-- A purpose names its access; the toggles are one click away. -->
			<section
				v-if="purpose && purpose !== 'custom'"
				class="rounded-xl bg-bg-surface p-4"
				data-testid="key-access-summary"
			>
				<div class="mb-2 flex items-center justify-between gap-3">
					<h3 class="text-sm font-medium text-text-primary">
						{{ t('dashboard.admin.team.api.index.form.accessLabel') }}
					</h3>
					<UiButton
						variant="ghost"
						size="sm"
						type="button"
						:disabled="isCreating"
						class="-mr-3"
						@click="adjust"
					>
						{{ t('dashboard.admin.team.api.index.form.adjust') }}
					</UiButton>
				</div>
				<dl class="space-y-1 text-sm">
					<div v-for="row in granted" :key="row.key" class="flex justify-between gap-4">
						<dt class="text-text-secondary">{{ row.area }}</dt>
						<dd class="text-right text-text-primary">{{ row.verbs }}</dd>
					</div>
				</dl>
			</section>

			<div v-else-if="purpose === 'custom'" class="space-y-5">
				<section v-for="group in API_ACCESS_GROUPS" :key="group.key">
					<h3 class="mb-1 text-xs font-medium text-text-tertiary">
						{{ t(`${base}.form.groups.${group.key}`) }}
					</h3>
					<div class="divide-y divide-border-subtle">
						<div
							v-for="row in group.rows"
							:key="row.key"
							role="group"
							:aria-labelledby="`key-area-${row.key}`"
							class="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
						>
							<div class="min-w-0">
								<p :id="`key-area-${row.key}`" class="text-sm font-medium text-text-primary">
									{{ t(`${base}.form.areas.${row.key}.label`) }}
								</p>
								<p class="text-xs text-text-tertiary">
									{{ t(`${base}.form.areas.${row.key}.description`) }}
								</p>
							</div>
							<div class="flex shrink-0 flex-wrap gap-1.5">
								<!-- The API's own scope name, which the docs and a 403 answer use. -->
								<UiTooltip
									v-for="scope in row.scopes"
									:key="scope.scope"
									:text="`${t(`${base}.scopes.${scope.key}.description`)} (${scope.scope})`"
								>
									<label
										class="inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand pointer-coarse:min-h-11"
										:class="[
											form.scopes.includes(scope.scope)
												? 'border-brand bg-brand/10 text-text-primary'
												: 'border-border-subtle text-text-secondary hover:border-border-default',
											isCreating ? 'cursor-not-allowed opacity-70' : 'cursor-pointer',
										]"
									>
										<input
											v-model="form.scopes"
											type="checkbox"
											class="sr-only"
											:value="scope.scope"
											:disabled="isCreating"
											:aria-label="t(`${base}.scopes.${scope.key}.label`)"
										/>
										<!-- Always takes its space, so ticking one does not move the others. -->
										<span
											class="flex h-3.5 w-3.5 items-center justify-center rounded-sm border"
											:class="
												form.scopes.includes(scope.scope) ? 'border-brand' : 'border-border-default'
											"
											aria-hidden="true"
										>
											<CheckIcon
												v-if="form.scopes.includes(scope.scope)"
												class="h-3 w-3 text-brand"
											/>
										</span>
										{{ t(`${base}.form.verbs.${scope.verb}`) }}
									</label>
								</UiTooltip>
							</div>
						</div>
					</div>
				</section>
			</div>
		</form>

		<template #footer>
			<!-- Beside the button, because the form above can be scrolled away. -->
			<p v-if="error" role="alert" class="flex w-full items-start gap-2 text-sm text-error">
				<CircleWarningIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				{{ error }}
			</p>
			<UiButton variant="secondary" type="button" :disabled="isCreating" @click="emit('close')">
				{{ t('common.cancel') }}
			</UiButton>
			<UiButton type="button" class="gap-2" :disabled="isCreating" @click="emit('submit')">
				<SpinnerIcon v-if="isCreating" class="w-4 h-4" />
				{{
					isCreating
						? t('dashboard.admin.team.api.index.form.creating')
						: t('dashboard.admin.team.api.index.form.submit')
				}}
			</UiButton>
		</template>
	</UiModal>
</template>
