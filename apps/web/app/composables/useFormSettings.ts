import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';

export type FormFieldType = 'email' | 'text' | 'checkbox';

export interface FormFieldDraft {
	key: string;
	label: string;
	type: FormFieldType;
	required: boolean;
}

interface FormEndpointRef {
	_id: Id<'formEndpoints'>;
	name: string;
	topicId?: Id<'topics'>;
	fields: FormFieldDraft[];
	redirectUrl?: string;
	honeypotFieldName?: string;
	isActive: boolean;
	doubleOptIn?: boolean;
}

/**
 * Default fields a brand-new form starts with — mirrors the backend default.
 * The label is stored data (and printed into the embed snippet the customer
 * pastes on their own site), not UI chrome, so it is deliberately not localized.
 */
const defaultFields = (): FormFieldDraft[] => [
	{ key: 'email', label: 'Email', type: 'email', required: true },
];

interface FormToDelete {
	_id: Id<'formEndpoints'>;
	name: string;
	totalSubmissions: number;
}

/**
 * Composable for form endpoint settings page.
 * Manages CRUD operations, modal state, embed code generation, and clipboard actions.
 */
export function useFormSettings() {
	const { t } = useI18n();
	const { isLoading: organizationLoading } = useOrganizationContext();

	// DATA: Convex queries
	const {
		data: formsData,
		isLoading: formsLoading,
		error: formsError,
		refetch: refetchForms,
	} = useOrganizationQuery(api.forms.endpoints.listByTeam);

	const { results: topicsData } = useTopicsList();

	const isLoading = computed(() => organizationLoading.value || formsLoading.value);

	// Mutations
	const { run: createForm } = useBackendOperation(api.forms.endpoints.create, {
		label: () => t('shared.useFormSettings.operations.createForm'),
	});
	const { run: updateForm } = useBackendOperation(api.forms.endpoints.update, {
		label: () => t('shared.useFormSettings.operations.updateForm'),
	});
	const { run: removeForm } = useBackendOperation(api.forms.endpoints.remove, {
		label: () => t('shared.useFormSettings.operations.deleteForm'),
	});

	// Convex site URL for embed code generation
	const runtimeConfig = useRuntimeConfig();
	const convexUrl = computed(() => {
		const url = runtimeConfig.public.convexSiteUrl || runtimeConfig.public.convexUrl;
		return url?.replace(/\/$/, '') || '';
	});

	// --- Toast notification (global) ---
	const { showToast: showNotification } = useToast();

	// --- Shared field-list editor ---
	// Both modals manage an ordered list of fields (key/label/type/required).
	// The editor mutates the supplied reactive array in place so the modal's
	// `fields` v-model and the create/update payload stay the same source.
	const makeFieldEditor = (fields: FormFieldDraft[]) => ({
		addField: () => {
			fields.push({ key: '', label: '', type: 'text', required: false });
		},
		removeField: (index: number) => {
			fields.splice(index, 1);
		},
		moveField: (index: number, direction: -1 | 1) => {
			const target = index + direction;
			if (target < 0 || target >= fields.length) return;
			const [moved] = fields.splice(index, 1);
			if (moved) fields.splice(target, 0, moved);
		},
	});

	// Trim/normalize fields and reject incomplete ones (blank key or label).
	// Returns null with an error message when a field is unusable.
	const normalizeFields = (
		fields: FormFieldDraft[]
	): { fields: FormFieldDraft[] } | { error: string } => {
		const cleaned: FormFieldDraft[] = [];
		const seen = new Set<string>();
		for (const field of fields) {
			const key = field.key.trim();
			const label = field.label.trim();
			if (!key || !label) {
				return { error: t('shared.useFormSettings.errors.fieldNeedsKeyAndLabel') };
			}
			if (seen.has(key)) {
				return { error: t('shared.useFormSettings.errors.duplicateFieldKey', { key }) };
			}
			seen.add(key);
			cleaned.push({ key, label, type: field.type, required: field.required });
		}
		if (cleaned.length === 0) {
			return { error: t('shared.useFormSettings.errors.noFields') };
		}
		// A form whose submissions can never resolve an address is dead on
		// arrival — forms/submission.ts rejects every POST with 'Email is
		// required'. Keep the editor's own "email is required" copy honest.
		if (!cleaned.some((f) => f.type === 'email')) {
			return { error: t('shared.useFormSettings.errors.emailFieldRequired') };
		}
		return { fields: cleaned };
	};

	// --- Add form modal ---
	const isAddModalOpen = ref(false);
	// A new form starts with double opt-in on: without it, the public endpoint
	// subscribes any address anyone types in.
	const addForm = reactive({
		name: '',
		topicId: '' as string,
		redirectUrl: '',
		honeypotFieldName: '',
		doubleOptIn: true,
		fields: defaultFields(),
	});
	const addFormErrors = reactive({ name: '', fields: '' });
	const isAdding = ref(false);
	const addFieldEditor = makeFieldEditor(addForm.fields);

	const resetAddForm = () => {
		addForm.name = '';
		addForm.topicId = '';
		addForm.redirectUrl = '';
		addForm.honeypotFieldName = '';
		addForm.doubleOptIn = true;
		addForm.fields.splice(0, addForm.fields.length, ...defaultFields());
		addFormErrors.name = '';
		addFormErrors.fields = '';
	};

	const validateAddForm = (): boolean => {
		addFormErrors.name = '';
		addFormErrors.fields = '';
		if (!addForm.name.trim()) {
			addFormErrors.name = t('shared.useFormSettings.errors.nameRequired');
			return false;
		}
		const result = normalizeFields(addForm.fields);
		if ('error' in result) {
			addFormErrors.fields = result.error;
			return false;
		}
		return true;
	};

	const handleAddForm = async () => {
		if (!validateAddForm()) return;
		const normalized = normalizeFields(addForm.fields);
		if ('error' in normalized) {
			addFormErrors.fields = normalized.error;
			return;
		}

		isAdding.value = true;
		const result = await createForm({
			name: addForm.name.trim(),
			topicId: addForm.topicId ? (addForm.topicId as Id<'topics'>) : undefined,
			fields: normalized.fields,
			redirectUrl: addForm.redirectUrl.trim() || undefined,
			honeypotFieldName: addForm.honeypotFieldName.trim() || undefined,
			doubleOptIn: addForm.doubleOptIn,
		});
		isAdding.value = false;
		if (!result.ok) return;
		showNotification(t('shared.useFormSettings.toasts.created'));
		isAddModalOpen.value = false;
		resetAddForm();
	};

	// --- Edit form modal ---
	const formToEdit = ref<FormEndpointRef | null>(null);
	const editForm = reactive({
		name: '',
		topicId: '' as string,
		redirectUrl: '',
		honeypotFieldName: '',
		doubleOptIn: false,
		fields: defaultFields(),
	});
	const editFormErrors = reactive({ name: '', fields: '' });
	const isSaving = ref(false);
	const editFieldEditor = makeFieldEditor(editForm.fields);

	const openEditModal = (form: FormEndpointRef | null) => {
		if (!form) return;
		formToEdit.value = form;
		editForm.name = form.name;
		editForm.topicId = form.topicId || '';
		editForm.redirectUrl = form.redirectUrl || '';
		editForm.honeypotFieldName = form.honeypotFieldName || '';
		editForm.doubleOptIn = form.doubleOptIn || false;
		// Clone so edits don't mutate the live query result before saving.
		const loaded = (form.fields?.length ? form.fields : defaultFields()).map((f) => ({
			...f,
		}));
		editForm.fields.splice(0, editForm.fields.length, ...loaded);
		editFormErrors.name = '';
		editFormErrors.fields = '';
	};

	const validateEditForm = (): boolean => {
		editFormErrors.name = '';
		editFormErrors.fields = '';
		if (!editForm.name.trim()) {
			editFormErrors.name = t('shared.useFormSettings.errors.nameRequired');
			return false;
		}
		const result = normalizeFields(editForm.fields);
		if ('error' in result) {
			editFormErrors.fields = result.error;
			return false;
		}
		return true;
	};

	const handleSaveEdit = async () => {
		if (!formToEdit.value) return;
		if (!validateEditForm()) return;
		const normalized = normalizeFields(editForm.fields);
		if ('error' in normalized) {
			editFormErrors.fields = normalized.error;
			return;
		}

		isSaving.value = true;
		const result = await updateForm({
			formEndpointId: formToEdit.value._id,
			name: editForm.name.trim(),
			// An emptied field is sent as a clear (null / ''): undefined would
			// leave the stored value in place.
			topicId: editForm.topicId ? (editForm.topicId as Id<'topics'>) : null,
			fields: normalized.fields,
			redirectUrl: editForm.redirectUrl.trim(),
			honeypotFieldName: editForm.honeypotFieldName.trim(),
			doubleOptIn: editForm.doubleOptIn,
		});
		isSaving.value = false;
		if (!result.ok) return;
		showNotification(t('shared.useFormSettings.toasts.updated'));
		formToEdit.value = null;
	};

	// --- Toggle active status ---
	const handleToggleActive = async (form: {
		_id: Id<'formEndpoints'>;
		isActive: boolean;
		name: string;
	}) => {
		const result = await updateForm({
			formEndpointId: form._id,
			isActive: !form.isActive,
		});
		if (!result.ok) return;
		showNotification(
			form.isActive
				? t('shared.useFormSettings.toasts.disabled', { name: form.name })
				: t('shared.useFormSettings.toasts.enabled', { name: form.name })
		);
	};

	// --- Delete form modal ---
	const formToDelete = ref<FormToDelete | null>(null);
	const isDeleting = ref(false);

	const handleDeleteForm = async () => {
		if (!formToDelete.value) return;

		isDeleting.value = true;
		const result = await removeForm({
			formEndpointId: formToDelete.value._id,
		});
		isDeleting.value = false;
		if (!result.ok) return;
		showNotification(t('shared.useFormSettings.toasts.deleted'));
		formToDelete.value = null;
	};

	// --- Expansion / embed code ---
	const expandedFormId = ref<Id<'formEndpoints'> | null>(null);
	const { copy, copiedKey } = useCopyToClipboard({ notify: false });
	const copiedCode = computed(() => copiedKey.value as string | null);

	const toggleFormExpansion = (formId: Id<'formEndpoints'>) => {
		expandedFormId.value = expandedFormId.value === formId ? null : formId;
	};

	// The languages the workspace writes emails in, its latest templates' ones. Read
	// only for an open form, which is where the embed code shows.
	const { results: templates } = useOrganizationPaginatedQuery(
		api.emailTemplates.emails.list,
		() => (expandedFormId.value ? {} : undefined),
		{ initialNumItems: 100 }
	);
	const emailLanguages = computed(() =>
		[
			...new Set(
				templates.value.flatMap(({ defaultLanguage, supportedLanguages }) => [
					defaultLanguage ?? 'en',
					...(supportedLanguages ?? []),
				])
			),
		].sort()
	);
	const chosenLanguage = ref<string>();
	/**
	 * The language of the page the embed code is for; undefined leaves it unnamed.
	 * Only a language the picker offers counts, and it shows for more than one.
	 */
	const embedLanguage = computed({
		get: () =>
			emailLanguages.value.length > 1
				? emailLanguages.value.find((language) => language === chosenLanguage.value)
				: undefined,
		set: (language) => {
			chosenLanguage.value = language;
		},
	});

	const getFormUrl = (formId: Id<'formEndpoints'>) => {
		return `${convexUrl.value}/forms/${formId}`;
	};

	const getEmbedCode = (form: {
		_id: Id<'formEndpoints'>;
		name: string;
		fields: Array<{ key: string; label: string; type: string; required: boolean }>;
		honeypotFieldName?: string;
	}) => {
		const formUrl = getFormUrl(form._id);
		const fields = form.fields ?? [{ key: 'email', label: 'Email', type: 'email', required: true }];

		const fieldHtml = fields
			.map((field) => {
				if (field.type === 'checkbox') {
					return `  <label>
    <input type="checkbox" name="${field.key}"${field.required ? ' required' : ''}>
    ${field.label}
  </label>`;
				}
				return `  <label>
    ${field.label}${field.required ? ' *' : ''}
    <input type="${field.type}" name="${field.key}" placeholder="${field.label}"${field.required ? ' required' : ''}>
  </label>`;
			})
			.join('\n');

		// `_hp_field` is the name forms/submission.ts checks when the form sets none.
		const honeypotHtml = `\n  <!-- Honeypot field for spam prevention (keep hidden) -->\n  <input type="text" name="${form.honeypotFieldName || '_hp_field'}" style="display:none" tabindex="-1" autocomplete="off">`;

		// forms/submittedData.ts reads the language of the page from this field.
		const languageHtml = embedLanguage.value
			? `\n  <input type="hidden" name="_language" value="${embedLanguage.value}">`
			: '';

		return `<form action="${formUrl}" method="POST">
${fieldHtml}${languageHtml}${honeypotHtml}
  <button type="submit">Subscribe</button>
</form>`;
	};

	const copyToClipboard = async (text: string, codeType: string) => {
		const ok = await copy(text, codeType);
		if (!ok) {
			showNotification(t('shared.useFormSettings.toasts.copyFailed'), 'error');
		}
	};

	// --- Helpers ---
	const getTopicName = (topicId?: Id<'topics'>) => {
		if (!topicId || !topicsData.value) return t('common.none');
		const list = topicsData.value.find((l) => l._id === topicId);
		return list?.name || t('common.unknown');
	};

	return {
		// Data
		formsData,
		formsError,
		refetchForms,
		topicsData,
		isLoading,

		// Add form
		isAddModalOpen,
		addForm,
		addFormErrors,
		isAdding,
		resetAddForm,
		handleAddForm,
		addFieldEditor,

		// Edit form
		formToEdit,
		editForm,
		editFormErrors,
		isSaving,
		openEditModal,
		handleSaveEdit,
		editFieldEditor,

		// Toggle active
		handleToggleActive,

		// Delete form
		formToDelete,
		isDeleting,
		handleDeleteForm,

		// Expansion / embed
		expandedFormId,
		copiedCode,
		toggleFormExpansion,
		getFormUrl,
		getEmbedCode,
		emailLanguages,
		embedLanguage,
		copyToClipboard,

		// Helpers
		getTopicName,
		formatDate,
	};
}
