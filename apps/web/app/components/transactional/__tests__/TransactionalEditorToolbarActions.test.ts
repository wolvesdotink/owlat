/**
 * Publishing a transactional email renders its HTML from the canvas, so with
 * unsaved edits it would put content live that the saved email does not hold.
 * Like the template editor, the toolbar holds Publish until the edits are
 * saved, and says why. Unpublish stays available: a published email refuses
 * saves, so holding Unpublish too would leave the edits with no way out.
 *
 * "Says why" has to reach a keyboard or screen-reader user too, so a held
 * control stays in the tab order (`aria-disabled`, not `disabled`) and carries
 * the reason as its accessible description. The real UiButton is mounted: it
 * is what turns a `disabled` prop into a native, unfocusable `disabled`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import type { Id } from '@owlat/api/dataModel';
import UiButton from '@owlat/ui/components/ui/Button.vue';

import TransactionalEditorToolbarActions from '../TransactionalEditorToolbarActions.vue';
import { createTestI18n, expectFullyLocalized, i18nStubs } from '~/__tests__/i18n';
import { tooltipOf } from '~/__tests__/tooltip';

let wrapper: VueWrapper | undefined;

/** Stands in for the teleported dialog: renders a confirm button while open. */
const ConfirmationDialogStub = defineComponent({
	props: { open: Boolean, title: String },
	emits: ['confirm', 'update:open'],
	setup(props, { emit }) {
		return () =>
			props.open
				? h('div', { 'data-testid': 'confirm-dialog' }, [
						h('p', props.title),
						h('button', { 'data-testid': 'confirm', onClick: () => emit('confirm') }, 'Confirm'),
					])
				: null;
	},
});

beforeEach(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

function mountToolbar(props: {
	hasChanges: boolean;
	isPublished?: boolean;
	isPendingReview?: boolean;
}) {
	wrapper = mount(TransactionalEditorToolbarActions, {
		attachTo: document.body,
		props: {
			emailId: 'email_1' as Id<'transactionalEmails'>,
			isPublished: props.isPublished ?? false,
			isPendingReview: props.isPendingReview ?? false,
			isPublishing: false,
			hasChanges: props.hasChanges,
		},
		global: {
			plugins: [createTestI18n()],
			components: { UiButton },
			stubs: { ShareLinksPopover: true, UiConfirmationDialog: ConfirmationDialogStub },
		},
	});
	return wrapper;
}

const publishButton = (w: VueWrapper, label: string) =>
	w.findAll('button').find((b) => b.text() === label)!;

/** The accessible description: the text of every `aria-describedby` target. */
function describedBy(el: HTMLElement): string {
	return (el.getAttribute('aria-describedby') ?? '')
		.split(/\s+/)
		.filter(Boolean)
		.map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
		.join(' ');
}

describe('TransactionalEditorToolbarActions — publish while dirty', () => {
	it('holds Publish with unsaved changes, focusable, with the save-first reason as its description', async () => {
		const w = mountToolbar({ hasChanges: true });
		const button = publishButton(w, 'Publish');
		const el = button.element as HTMLButtonElement;

		expect(el.disabled).toBe(false);
		expect(button.attributes('aria-disabled')).toBe('true');
		// Focus opens the tooltip with the same reason; it is not read twice.
		el.focus();
		expect(document.activeElement).toBe(el);
		expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
			'Save your changes before publishing'
		);
		expect(describedBy(el)).toBe('Save your changes before publishing');
		expect(button.attributes('title')).toBeUndefined();

		await button.trigger('click');
		await button.trigger('keydown', { key: 'Enter' });
		expect(w.emitted('toggle-publish')).toBeUndefined();
		expectFullyLocalized(w);
	});

	it('fades a held control without `opacity`, which would fade its focus ring too', () => {
		const held = publishButton(mountToolbar({ hasChanges: true }), 'Publish');
		expect(held.classes().some((c) => c.startsWith('opacity-'))).toBe(false);
		wrapper!.unmount();

		const pending = publishButton(
			mountToolbar({ hasChanges: false, isPendingReview: true }),
			'Awaiting review'
		);
		expect(pending.classes().some((c) => c.startsWith('opacity-'))).toBe(false);
	});

	it('keeps Unpublish enabled with unsaved changes, so the edits can be saved after it', async () => {
		const w = mountToolbar({ hasChanges: true, isPublished: true });
		const button = publishButton(w, 'Unpublish');

		expect(button.attributes('disabled')).toBeUndefined();
		expect(button.attributes('aria-disabled')).toBeUndefined();
		expect(button.attributes('aria-describedby')).toBeUndefined();
		expect(tooltipOf(w, button)).toBe('Return this email to draft (stops new sends)');
		expect(button.attributes('title')).toBeUndefined();
		await button.trigger('click');
		await w.get('[data-testid="confirm"]').trigger('click');
		expect(w.emitted('toggle-publish')).toHaveLength(1);
	});

	it('asks before Unpublish, which stops every API send of a live email', async () => {
		const w = mountToolbar({ hasChanges: false, isPublished: true });
		expect(w.find('[data-testid="confirm-dialog"]').exists()).toBe(false);

		await publishButton(w, 'Unpublish').trigger('click');
		expect(w.emitted('toggle-publish')).toBeUndefined();
		expect(w.find('[data-testid="confirm-dialog"]').exists()).toBe(true);

		await w.get('[data-testid="confirm"]').trigger('click');
		expect(w.emitted('toggle-publish')).toHaveLength(1);
		expect(w.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
	});

	it('enables Publish once the edits are saved, with no unavailable reason left behind', async () => {
		const w = mountToolbar({ hasChanges: false });
		const button = publishButton(w, 'Publish');

		expect(button.attributes('disabled')).toBeUndefined();
		expect(button.attributes('aria-disabled')).toBeUndefined();
		expect(button.attributes('aria-describedby')).toBeUndefined();
		expect(w.find('.sr-only[id]').exists()).toBe(false);
		expect(tooltipOf(w, button)).toBe('Publish this email to make it sendable via the API');
		expect(button.attributes('title')).toBeUndefined();
		await button.trigger('click');
		expect(w.emitted('toggle-publish')).toHaveLength(1);
	});

	it('drops the held state as soon as the edits are saved', async () => {
		const w = mountToolbar({ hasChanges: true });
		await w.setProps({ hasChanges: false });
		const button = publishButton(w, 'Publish');

		expect(button.attributes('aria-disabled')).toBeUndefined();
		await button.trigger('click');
		expect(w.emitted('toggle-publish')).toHaveLength(1);
	});
});

describe('TransactionalEditorToolbarActions — email check', () => {
	it('offers the check for a draft with unsaved changes, as it reads the canvas', async () => {
		const w = mountToolbar({ hasChanges: true });
		await publishButton(w, 'Check email').trigger('click');
		expect(w.emitted('check')).toHaveLength(1);
	});
});

describe('TransactionalEditorToolbarActions — awaiting review', () => {
	it('is focusable and describes why there is nothing to do', async () => {
		const w = mountToolbar({ hasChanges: false, isPendingReview: true });
		const button = publishButton(w, 'Awaiting review');
		const el = button.element as HTMLButtonElement;

		expect(el.disabled).toBe(false);
		expect(button.attributes('aria-disabled')).toBe('true');
		el.focus();
		expect(document.activeElement).toBe(el);
		expect(tooltipOf(w, button)).toBe(
			'Flagged by the content scanner — an admin must approve this email before it can be sent.'
		);
		expect(describedBy(el)).toBe(
			'Flagged by the content scanner — an admin must approve this email before it can be sent.'
		);

		await button.trigger('click');
		expect(w.emitted('toggle-publish')).toBeUndefined();
		expect(publishButton(w, 'Publish')).toBeUndefined();
		expectFullyLocalized(w);
	});
});
