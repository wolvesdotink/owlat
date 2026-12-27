/**
 * The readiness line that sits beside the send/schedule buttons. The copy rules
 * are audited in `~/lib/__tests__/sendReadiness`; this suite covers the two
 * things only the component decides:
 *   - it renders NOTHING when there is nothing honest to say (an unmeasured cap
 *     must not leave an empty box beside the send button), and
 *   - a capped day is dressed as information, never as the error treatment.
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';

import FallbackAdvice from '../FallbackAdvice.vue';
import SendReadinessNote from '../SendReadinessNote.vue';
import type { SendingReadiness } from '~/lib/sendReadiness';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { useFormat } from '~/composables/useFormat';

// The note resolves the copy `~/lib/sendReadiness` derives, so `useI18n` has to
// resolve exactly as it does in the app (an auto-import, hence a global).
const estimate = ref<{ estimatedDays: number; isTruncated: boolean } | undefined>();
const isAdmin = ref(true);
Object.assign(globalThis, i18nStubs, {
	useFormat,
	usePermissions: () => ({ isAdmin }),
	useOrganizationQuery: () => ({ data: estimate }),
});

const NOW = Date.UTC(2026, 0, 5, 12, 0);

function mountNote(readiness: SendingReadiness | null, audienceSize: number | null = null) {
	return mount(SendReadinessNote, {
		props: { readiness, audienceSize, now: NOW },
		global: {
			plugins: [createTestI18n()],
			components: { LazyCampaignsFallbackAdvice: FallbackAdvice },
			stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } },
		},
	});
}

describe('SendReadinessNote', () => {
	it('renders nothing at all while capacity is unmeasured', () => {
		expect(mountNote(null).find('[data-testid="send-readiness-note"]').exists()).toBe(false);
		expect(
			mountNote({ capped: false, reason: 'no_projection' })
				.find('[data-testid="send-readiness-note"]')
				.exists()
		).toBe(false);
	});

	it("quotes today's headroom where the operator acts", () => {
		const wrapper = mountNote({ capped: true, today: 1500, growsTo: null, growsAt: null });
		expect(wrapper.text()).toContain('You can send to about 1,500 contacts today');
	});

	it('treats a paced audience as information, not an error', () => {
		const wrapper = mountNote({ capped: true, today: 500, growsTo: null, growsAt: null }, 2000);
		const html = wrapper.html();
		expect(wrapper.text()).toContain('paced over the following days');
		// The refusal palette (destructive/error) is never used for a normal
		// warming state — accent is.
		expect(html).not.toContain('error');
		expect(html).toContain('accent');
	});

	it('warns — but does not alarm — on a spent day', () => {
		const wrapper = mountNote({
			capped: true,
			today: 0,
			growsTo: 700,
			growsAt: Date.UTC(2026, 0, 6),
		});
		expect(wrapper.text()).toContain("Today's sending capacity is used up");
		expect(wrapper.text()).toContain('grows to about 700 tomorrow');
		expect(wrapper.html()).toContain('warning');
	});
});

describe('what a fallback provider would change', () => {
	const paced = { capped: true as const, today: 500, growsTo: null, growsAt: null };
	const advice = (state: 'none' | 'unready', label: string | null = null) =>
		mountNote({ ...paced, fallback: { state, label } }, 20_000).find(
			'[data-testid="fallback-advice"]'
		);

	it('says how many days the send takes without one, and links to the choice', () => {
		estimate.value = { estimatedDays: 12, isTruncated: false };
		expect(advice('none').text()).toContain('Without a fallback provider this takes about 12 days');
		expect(advice('none').find('a').attributes('href')).toBe(
			'/dashboard/admin/delivery/provider-routing'
		);
		estimate.value = { estimatedDays: 60, isTruncated: true };
		expect(advice('none').text()).toContain('more than 60 days');
	});

	it('gives no number before the estimate is there', () => {
		estimate.value = undefined;
		expect(advice('none').text()).toContain('the rest waits for the next days');
	});

	it('names a provider that cannot take the mail yet', () => {
		expect(advice('unready', 'Resend').text()).toContain('Resend is chosen as the fallback');
	});

	it('shows a member the days without a link they cannot follow', () => {
		isAdmin.value = false;
		expect(advice('none').find('a').exists()).toBe(false);
		isAdmin.value = true;
	});
});
