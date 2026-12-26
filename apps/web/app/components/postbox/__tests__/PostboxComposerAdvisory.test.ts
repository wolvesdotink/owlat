/**
 * Coach reads the message in both modes. A revision replaces the whole text, so
 * with a design open the box gives way to the reason it is not offered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import PostboxComposerAdvisory from '../PostboxComposerAdvisory.vue';

beforeEach(() => vi.stubGlobal('useI18n', i18nStubs.useI18n));

function mountAdvisory(designOpen: boolean) {
	return mount(PostboxComposerAdvisory, {
		props: {
			bodyHtml: '<p>The invoice is attached.</p>',
			aiEnabled: true,
			designOpen,
			mailboxId: 'mbx-1' as never,
		},
		global: {
			plugins: [createTestI18n()],
			stubs: { PostboxCoachPanel: true, AiReviseBox: true },
		},
	});
}

describe('PostboxComposerAdvisory', () => {
	it.each([
		['writing', false],
		['designing', true],
	])('coaches the text while %s', (_name, designOpen) => {
		const panel = mountAdvisory(designOpen).find('postbox-coach-panel-stub');
		expect(panel.attributes('draft-text')).toBe('The invoice is attached.');
	});

	it('offers a revision in plain writing only, and says so', () => {
		const writing = mountAdvisory(false);
		expect(writing.find('ai-revise-box-stub').exists()).toBe(true);
		expect(writing.find('[data-testid="revise-needs-writing"]').exists()).toBe(false);

		const designing = mountAdvisory(true);
		expect(designing.find('ai-revise-box-stub').exists()).toBe(false);
		expect(designing.get('[data-testid="revise-needs-writing"]').text()).toMatch(/writing/);
	});
});
