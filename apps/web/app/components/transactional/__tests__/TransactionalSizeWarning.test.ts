/**
 * The transactional editor's size warning: the saved email's largest language
 * against Gmail's clipping limit, silent below it. The footer counts only where
 * a send adds it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import TransactionalSizeWarning from '../TransactionalSizeWarning.vue';
import type { StoredTransactionalHtml } from '~/lib/presendChecks/size';
import { createTestI18n, i18nStubs, localizedWith } from '~/__tests__/i18n';

const i18n = createTestI18n();

beforeEach(() => {
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('useLocalized', () => localizedWith(i18n.global.t));
});

const html = (kb: number) => 'x'.repeat(kb * 1024);

function warning(email: StoredTransactionalHtml): string {
	return mount(TransactionalSizeWarning, { props: { email }, global: { plugins: [i18n] } }).text();
}

describe('TransactionalSizeWarning', () => {
	it('says nothing about an email Gmail shows in full, or one without HTML yet', () => {
		expect(warning({ htmlContent: html(60), htmlTranslations: '{}' })).toBe('');
		expect(warning({})).toBe('');
	});

	it('warns close to the limit and above it', () => {
		expect(warning({ htmlContent: html(95) })).toContain("95 KB as delivered, close to Gmail's");
		expect(warning({ htmlContent: html(120) })).toBe(
			'About 120 KB as delivered. Gmail clips messages above 102 KB and hides the rest behind “View entire message”.'
		);
	});

	it('counts the unsubscribe footer where the email has one', () => {
		expect(warning({ htmlContent: html(101) })).toContain('close to');
		expect(warning({ htmlContent: html(101), showUnsubscribe: true })).toContain(
			'unsubscribe footer included'
		);
	});

	it('judges the largest language', () => {
		const htmlTranslations = JSON.stringify({ de: { htmlContent: html(110), subject: 'Hallo' } });
		expect(warning({ htmlContent: html(20), htmlTranslations })).toContain('About 110 KB');
		expect(warning({ htmlContent: html(20), htmlTranslations: '{broken' })).toBe('');
	});
});
