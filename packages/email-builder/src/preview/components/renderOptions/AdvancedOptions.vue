<script setup lang="ts">
import { useId } from 'vue';
import { PlusIcon, TrashIcon } from '@coolicons/vue';
import { languageDirection } from '@owlat/shared/languageDirection';
import { useBuilderI18n } from '../../../i18n/useBuilderI18n';
import SettingsAccordion from './SettingsAccordion.vue';
import { useRenderOptionsDraft } from './useRenderOptionsDraft';

const { t } = useBuilderI18n();

const uid = useId();
const fieldId = (name: string) => `ep-render-${name}-${uid}`;

const { local, emitUpdate, addFontUrl, removeFontUrl } = useRenderOptionsDraft();
</script>

<template>
	<SettingsAccordion>
		<template #title>{{ t('builder.preview.renderOptions.advanced') }}</template>

		<!-- Breakpoint -->
		<div class="ep-settings-field">
			<label :for="fieldId('breakpoint')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.breakpoint')
			}}</label>
			<input
				:id="fieldId('breakpoint')"
				v-model.number="local.breakpoint"
				type="number"
				class="ep-settings-input ep-settings-input-number"
				:min="320"
				:max="768"
				@change="emitUpdate()"
			/>
		</div>

		<!-- Language -->
		<div class="ep-settings-field">
			<label :for="fieldId('lang')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.language')
			}}</label>
			<input
				:id="fieldId('lang')"
				v-model="local.lang"
				type="text"
				class="ep-settings-input"
				placeholder="en"
				@change="
					local.direction = languageDirection(local.lang);
					emitUpdate();
				"
			/>
		</div>

		<!-- Validation Level -->
		<div class="ep-settings-field">
			<label :for="fieldId('validation')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.validationLevel')
			}}</label>
			<select
				:id="fieldId('validation')"
				v-model="local.validationLevel"
				class="ep-settings-select"
				@change="emitUpdate()"
			>
				<option value="skip">{{ t('builder.preview.renderOptions.validation.skip') }}</option>
				<option value="soft">{{ t('builder.preview.renderOptions.validation.soft') }}</option>
				<option value="strict">
					{{ t('builder.preview.renderOptions.validation.strict') }}
				</option>
			</select>
		</div>

		<!-- Title -->
		<div class="ep-settings-field">
			<label :for="fieldId('title')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.emailTitle')
			}}</label>
			<input
				:id="fieldId('title')"
				v-model="local.title"
				type="text"
				class="ep-settings-input"
				:placeholder="t('builder.preview.renderOptions.emailTitlePlaceholder')"
				@change="emitUpdate()"
			/>
		</div>

		<!-- Preheader Text -->
		<div class="ep-settings-field">
			<label :for="fieldId('preheader')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.preheader')
			}}</label>
			<input
				:id="fieldId('preheader')"
				v-model="local.preheaderText"
				type="text"
				class="ep-settings-input"
				:placeholder="t('builder.preview.renderOptions.preheaderPlaceholder')"
				@change="emitUpdate()"
			/>
		</div>

		<!-- Custom CSS -->
		<div class="ep-settings-field">
			<label :for="fieldId('css')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.customCss')
			}}</label>
			<textarea
				:id="fieldId('css')"
				v-model="local.customCss"
				class="ep-settings-textarea"
				rows="4"
				placeholder=".custom-class { color: red; }"
				:aria-describedby="fieldId('css-hint')"
				@change="emitUpdate()"
			></textarea>
			<p :id="fieldId('css-hint')" class="ep-settings-hint">
				{{ t('builder.preview.renderOptions.customCssHint') }}
			</p>
		</div>

		<!-- Font URLs -->
		<div class="ep-settings-field">
			<span :id="fieldId('fonts')" class="ep-settings-label">{{
				t('builder.preview.renderOptions.fontUrls')
			}}</span>
			<div class="ep-settings-list" role="group" :aria-labelledby="fieldId('fonts')">
				<div v-for="(url, idx) in local.fontUrls" :key="idx" class="ep-settings-list-item">
					<input
						v-model="local.fontUrls[idx]"
						type="text"
						class="ep-settings-input"
						:aria-label="t('builder.preview.renderOptions.fontUrl', { index: idx + 1 })"
						placeholder="https://fonts.googleapis.com/css2?family=..."
						@change="emitUpdate()"
					/>
					<button
						type="button"
						class="ep-settings-list-remove"
						:aria-label="t('builder.preview.renderOptions.removeFontUrl', { index: idx + 1 })"
						@click="removeFontUrl(idx)"
					>
						<TrashIcon class="ep-settings-list-remove-icon" aria-hidden="true" />
					</button>
				</div>
				<button type="button" class="ep-settings-list-add" @click="addFontUrl">
					<PlusIcon class="ep-settings-list-add-icon" aria-hidden="true" />
					{{ t('builder.preview.renderOptions.addFontUrl') }}
				</button>
			</div>
		</div>
	</SettingsAccordion>
</template>

<style scoped src="./fields.css"></style>

<style scoped>
.ep-settings-select {
	padding: 6px 8px;
	background: var(--ep-bg-surface);
	border: 1px solid var(--ep-border-subtle);
	border-radius: 6px;
	color: var(--ep-text-primary);
	font-size: 12px;
	outline: none;
}

.ep-settings-select:focus {
	border-color: var(--ep-brand);
}

.ep-settings-textarea {
	padding: 6px 8px;
	background: var(--ep-bg-surface);
	border: 1px solid var(--ep-border-subtle);
	border-radius: 6px;
	color: var(--ep-text-primary);
	font-size: 12px;
	font-family: var(--ep-font-mono);
	resize: vertical;
	outline: none;
}

.ep-settings-textarea:focus {
	border-color: var(--ep-brand);
}

.ep-settings-hint {
	margin: 0;
	font-size: 11px;
	line-height: 1.4;
	color: var(--ep-text-secondary);
}

.ep-settings-list {
	display: flex;
	flex-direction: column;
	gap: 6px;
}

.ep-settings-list-item {
	display: flex;
	gap: 6px;
	align-items: center;
}

.ep-settings-list-item .ep-settings-input {
	flex: 1;
}
</style>
