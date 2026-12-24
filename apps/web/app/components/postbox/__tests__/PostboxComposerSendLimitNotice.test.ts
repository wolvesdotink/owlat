/** The composer's sending limit notice: which limit, and when sending works again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import type { SendLimitHit } from '~/composables/postbox/usePostboxComposeSendRefusals';
import { formatDateTime } from '~/utils/formatters';
import PostboxComposerSendLimitNotice from '../PostboxComposerSendLimitNotice.vue';

const NOW = new Date(2026, 9, 21, 10, 20).getTime();
const HOUR_ENDS = new Date(2026, 9, 21, 11, 0).getTime();

beforeEach(() => {
	vi.useFakeTimers({ now: NOW });
	vi.stubGlobal('useI18n', i18nStubs.useI18n);
	vi.stubGlobal('formatDateTime', formatDateTime);
});
afterEach(() => {
	vi.useRealTimers();
});

const mountNotice = (hit: SendLimitHit) =>
	mount(PostboxComposerSendLimitNotice, {
		props: { hit },
		global: { plugins: [createTestI18n()] },
	});

describe('PostboxComposerSendLimitNotice', () => {
	it('names the limit and the time, then says sending works again', async () => {
		const wrapper = mountNotice({ window: 'hour', limit: 500, retryAt: HOUR_ENDS });
		expect(wrapper.attributes('role')).toBe('alert');
		expect(wrapper.text()).toBe(
			`Not sent: this mailbox has reached its limit of 500 recipients an hour. You can send again from ${formatDateTime(HOUR_ENDS)}. Your draft is saved.`
		);

		await vi.advanceTimersByTimeAsync(HOUR_ENDS - NOW);
		expect(wrapper.attributes('role')).toBe('status');
		expect(wrapper.text()).toContain('You can send it now.');
	});

	it('gives no time for a message with too many recipients', () => {
		const wrapper = mountNotice({ window: 'day', limit: 2000 });
		expect(wrapper.text()).toBe(
			'This email has too many recipients. A mailbox can send to 2000 recipients a day.'
		);
	});
});
