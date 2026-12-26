import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ref } from 'vue';
import type { Id } from '@owlat/api/dataModel';
import { createTestI18n } from '~/__tests__/i18n';
import { useFormSettings } from '../useFormSettings';

// Every label, error and toast in the composable now comes from the catalog
// through the `useI18n` auto-import; mounting the real messages keeps these
// assertions on the English copy a member reads.
const i18n = createTestI18n();

/**
 * Regression test for the form-field-builder wiring (MISSING_FEATURES gap:
 * "Form builder UI cannot configure form fields"). Before this, addForm/editForm
 * never carried a `fields` list, so create() always fell back to its single
 * {email} default and update() never altered fields. These tests prove the
 * field editor mutates the list and that the add/save handlers pass the
 * configured fields to the create/update mutations.
 */
describe('useFormSettings field editor', () => {
	let createCalls: Array<Record<string, unknown>>;
	let updateCalls: Array<Record<string, unknown>>;

	beforeEach(() => {
		createCalls = [];
		updateCalls = [];

		vi.stubGlobal('useI18n', () => i18n.global);
		vi.stubGlobal('useOrganizationContext', () => ({
			isLoading: ref(false),
			hasActiveOrganization: ref(true),
		}));
		vi.stubGlobal('useOrganizationQuery', () => ({
			data: ref([]),
			isLoading: ref(false),
		}));
		vi.stubGlobal('useOrganizationPaginatedQuery', () => ({ results: ref([]) }));
		vi.stubGlobal('useTopicsList', () => ({ results: ref([]) }));
		vi.stubGlobal('useRuntimeConfig', () => ({
			public: { convexSiteUrl: 'https://x.test', convexUrl: 'https://x.test' },
		}));
		vi.stubGlobal('useToast', () => ({ showToast: vi.fn() }));
		vi.stubGlobal('formatDate', (ts: number) => String(ts));
		vi.stubGlobal('useCopyToClipboard', () => ({
			copy: vi.fn().mockResolvedValue(true),
			copiedKey: ref(null),
		}));
		vi.stubGlobal(
			'useBackendOperation',
			(_fn: unknown, options: { label: string | (() => string) }) => ({
				run: (args: Record<string, unknown>) => {
					// Localized surfaces pass a getter so the label follows the locale.
					const label = typeof options.label === 'function' ? options.label() : options.label;
					if (label === 'Create form endpoint') {
						createCalls.push(args);
						return Promise.resolve('form1');
					}
					if (label === 'Update form endpoint') {
						updateCalls.push(args);
						return Promise.resolve('form1');
					}
					return Promise.resolve('ok');
				},
				isLoading: ref(false),
				inlineError: ref(null),
			})
		);
	});

	it('names no page language once the picker no longer offers it', () => {
		const templates = ref([{ defaultLanguage: 'en', supportedLanguages: ['de'] }]);
		vi.stubGlobal('useOrganizationPaginatedQuery', () => ({ results: templates }));
		const s = useFormSettings();
		const form = { _id: 'form1' as Id<'formEndpoints'>, name: 'Newsletter', fields: [] };
		s.embedLanguage.value = 'de';
		expect(s.getEmbedCode(form)).toContain('name="_language" value="de"');
		templates.value = [{ defaultLanguage: 'de', supportedLanguages: [] }];
		expect(s.getEmbedCode(form)).not.toContain('_language');
	});

	it('starts a new form with double opt-in on, and sends the choice to create()', async () => {
		const s = useFormSettings();
		expect(s.addForm.doubleOptIn).toBe(true);
		s.addForm.name = 'Newsletter';
		await s.handleAddForm();
		expect(createCalls[0]!.doubleOptIn).toBe(true);
	});

	it('sends single opt-in when the operator switches double opt-in off', async () => {
		const s = useFormSettings();
		s.addForm.name = 'Newsletter';
		s.addForm.doubleOptIn = false;
		await s.handleAddForm();
		expect(createCalls[0]!.doubleOptIn).toBe(false);
	});

	it('add/remove/move helpers mutate the field list in place', () => {
		const s = useFormSettings();
		s.addFieldEditor.addField();
		expect(s.addForm.fields).toHaveLength(2);
		s.addForm.fields[1]!.key = 'firstName';
		s.addForm.fields[1]!.label = 'First name';

		// Move the new field up to the front.
		s.addFieldEditor.moveField(1, -1);
		expect(s.addForm.fields[0]!.key).toBe('firstName');

		// Moving past the edges is a no-op.
		s.addFieldEditor.moveField(0, -1);
		expect(s.addForm.fields[0]!.key).toBe('firstName');

		s.addFieldEditor.removeField(0);
		expect(s.addForm.fields).toHaveLength(1);
		expect(s.addForm.fields[0]!.key).toBe('email');
	});

	it('handleAddForm passes the configured fields to create()', async () => {
		const s = useFormSettings();
		s.addForm.name = 'Newsletter';
		s.addFieldEditor.addField();
		s.addForm.fields[1]!.key = 'firstName';
		s.addForm.fields[1]!.label = 'First name';
		s.addForm.fields[1]!.type = 'text';

		await s.handleAddForm();

		expect(createCalls).toHaveLength(1);
		expect(createCalls[0]!.fields).toEqual([
			{ key: 'email', label: 'Email', type: 'email', required: true },
			{ key: 'firstName', label: 'First name', type: 'text', required: false },
		]);
	});

	it('rejects a blank field key/label without calling create()', async () => {
		const s = useFormSettings();
		s.addForm.name = 'Newsletter';
		s.addFieldEditor.addField(); // blank key + label

		await s.handleAddForm();

		expect(createCalls).toHaveLength(0);
		expect(s.addFormErrors.fields).toBeTruthy();
	});

	it('rejects duplicate field keys without calling create()', async () => {
		const s = useFormSettings();
		s.addForm.name = 'Newsletter';
		s.addFieldEditor.addField();
		s.addForm.fields[1]!.key = 'email';
		s.addForm.fields[1]!.label = 'Dupe';

		await s.handleAddForm();

		expect(createCalls).toHaveLength(0);
		expect(s.addFormErrors.fields).toContain('email');
	});

	it('rejects removing the email field via add-form save', async () => {
		const s = useFormSettings();
		s.addForm.name = 'Newsletter';
		// Replace the seeded email field with a text-only field, then add a
		// second text field — mirrors a user deleting the email row in the UI.
		s.addForm.fields[0]!.key = 'firstName';
		s.addForm.fields[0]!.label = 'First name';
		s.addForm.fields[0]!.type = 'text';
		s.addFieldEditor.addField();
		s.addForm.fields[1]!.key = 'lastName';
		s.addForm.fields[1]!.label = 'Last name';
		s.addForm.fields[1]!.type = 'text';

		await s.handleAddForm();

		expect(createCalls).toHaveLength(0);
		expect(s.addFormErrors.fields).toMatch(/email/i);
	});

	it('rejects an edit that drops the email field', async () => {
		const s = useFormSettings();
		s.openEditModal({
			_id: 'form1',
			name: 'Signup',
			fields: [
				{ key: 'email', label: 'Email', type: 'email' as const, required: true },
				{ key: 'firstName', label: 'First name', type: 'text' as const, required: false },
			],
			isActive: true,
		} as never);
		// Delete the email field (index 0); a second field remains, so the UI
		// remove button would have been enabled.
		s.editFieldEditor.removeField(0);

		await s.handleSaveEdit();

		expect(updateCalls).toHaveLength(0);
		expect(s.editFormErrors.fields).toMatch(/email/i);
	});

	it('openEditModal loads the form fields without mutating the source', () => {
		const s = useFormSettings();
		const source = {
			_id: 'form1',
			name: 'Signup',
			fields: [
				{ key: 'email', label: 'Email', type: 'email' as const, required: true },
				{ key: 'lastName', label: 'Last name', type: 'text' as const, required: false },
			],
			isActive: true,
		};
		s.openEditModal(source as never);

		expect(s.editForm.fields).toHaveLength(2);
		// Editing the loaded copy must not touch the live query result.
		s.editForm.fields[0]!.label = 'Changed';
		expect(source.fields[0]!.label).toBe('Email');
	});

	it('handleSaveEdit passes the edited fields to update()', async () => {
		const s = useFormSettings();
		s.openEditModal({
			_id: 'form1',
			name: 'Signup',
			fields: [{ key: 'email', label: 'Email', type: 'email' as const, required: true }],
			isActive: true,
		} as never);
		s.editFieldEditor.addField();
		s.editForm.fields[1]!.key = 'consent';
		s.editForm.fields[1]!.label = 'I agree';
		s.editForm.fields[1]!.type = 'checkbox';
		s.editForm.fields[1]!.required = true;

		await s.handleSaveEdit();

		expect(updateCalls).toHaveLength(1);
		expect(updateCalls[0]!.fields).toEqual([
			{ key: 'email', label: 'Email', type: 'email', required: true },
			{ key: 'consent', label: 'I agree', type: 'checkbox', required: true },
		]);
	});

	it('handleSaveEdit sends clearing values for an emptied topic, redirect URL and honeypot field', async () => {
		const s = useFormSettings();
		s.openEditModal({
			_id: 'form1',
			name: 'Signup',
			topicId: 'topic1',
			redirectUrl: 'https://owlat.example.com/thanks',
			honeypotFieldName: 'website',
			fields: [{ key: 'email', label: 'Email', type: 'email' as const, required: true }],
			isActive: true,
		} as never);
		s.editForm.topicId = '';
		s.editForm.redirectUrl = '  ';
		s.editForm.honeypotFieldName = '';

		await s.handleSaveEdit();

		expect(updateCalls).toHaveLength(1);
		expect(updateCalls[0]).toMatchObject({
			topicId: null,
			redirectUrl: '',
			honeypotFieldName: '',
		});
	});

	it('puts the spam trap the server checks into every embed code', () => {
		const { getEmbedCode } = useFormSettings();
		const form = { _id: 'form1' as never, name: 'Signup', fields: [] };
		expect(getEmbedCode(form)).toContain('name="_hp_field" style="display:none"');
		expect(getEmbedCode({ ...form, honeypotFieldName: 'website' })).toContain('name="website"');
	});
});
