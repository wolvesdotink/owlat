/**
 * Guided Add-Domain form — piece C2 of the DNS Setup Revamp.
 *
 * The modal body is now a real component, so these are REAL MOUNTS (not source
 * assertions): we drive the two fields and assert the composed value, the live
 * preview, the apex path, paste-a-full-domain round-tripping through the shared
 * PSL module (including co.uk suffixes), and that the freemail block still fires
 * and gates submit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { trySplitZone } from '@owlat/shared';

import AddDomainForm from '../AddDomainForm.vue';
import type { BackendOperationOptions } from '~/composables/useBackendOperation';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';

/** The backend's answer to "does this zone exist?", asked when the domain field is left. */
const checkZoneExists = vi.fn(
	async (_args: { domain: string }): Promise<{ ok: boolean; result?: boolean | null }> => ({
		ok: false,
	})
);

const useBackendOperation = vi.fn((_operation: unknown, _options: BackendOperationOptions) => ({
	run: checkZoneExists,
}));

// The form renders its copy through vue-i18n; both are Nuxt auto-imports.
Object.assign(globalThis, {
	useI18n: i18nStubs.useI18n,
	useBackendOperation,
});

const stubs = {
	NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
	// The receiving-mode choice has its own suite (externalReceiving.test.ts);
	// inert here so these assertions stay about the domain/subdomain compose.
	DomainsReceivingModeChoice: true,
};

function mountForm() {
	return mount(AddDomainForm, { global: { plugins: [createTestI18n()], stubs } });
}

// The DOM ids are per-instance (useId), so query by stable test hooks and assert
// the aria links by cross-referencing the elements' actual ids.
const domainInput = (w: ReturnType<typeof mountForm>) => w.get('[data-testid="domain-input"]');
const subInput = (w: ReturnType<typeof mountForm>) => w.get('[data-testid="sub-input"]');
const preview = (w: ReturnType<typeof mountForm>) => w.find('[data-testid="address-preview"]');

describe('AddDomainForm — compose + preview', () => {
	beforeEach(() => {
		checkZoneExists.mockReset().mockResolvedValue({ ok: false });
	});

	it('defaults to the recommended mail subdomain and previews it as an example promise', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		await domainInput(w).trigger('blur');
		// domain + default sub compose to mail.example.com.
		expect(preview(w).text()).toContain("You'll send as");
		expect(preview(w).text()).toContain('you@mail.example.com');
	});

	it('recomposes the preview live as the subdomain changes', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		await subInput(w).setValue('post');
		expect(preview(w).text()).toContain('you@post.example.com');
	});

	it('frames the empty state as an example, not a promise', () => {
		const w = mountForm();
		// Nothing typed yet → example wording, plain (non-bold) address.
		expect(preview(w).exists()).toBe(true);
		expect(preview(w).text()).toContain('For example');
		expect(preview(w).find('strong').exists()).toBe(false);
	});

	it('exposes the preview to the domain input via aria-describedby', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		const previewId = preview(w).attributes('id');
		expect(previewId).toBeTruthy();
		expect(domainInput(w).attributes('aria-describedby')).toBe(previewId);
	});
});

describe('AddDomainForm — error messages bound to their inputs', () => {
	it('binds the domain error to the domain input via aria-describedby', async () => {
		const w = mountForm();
		await w.get('form').trigger('submit'); // empty → required error
		const err = w.get('[data-testid="domain-error"]');
		expect(err.text()).toContain('Enter your domain');
		// The error is suppressed-with-preview, so describedby names the error id.
		const describedBy = domainInput(w).attributes('aria-describedby') ?? '';
		expect(describedBy.split(' ')).toContain(err.attributes('id'));
	});

	it('binds the subdomain error to the subdomain input via aria-describedby', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		await subInput(w).setValue('not_valid');
		await subInput(w).trigger('blur');
		const err = w.get('[data-testid="sub-error"]');
		expect(err.text().toLowerCase()).toContain('letters, digits and hyphens');
		expect(subInput(w).attributes('aria-describedby')).toBe(err.attributes('id'));
	});
});

describe('AddDomainForm — the per-stream layout is proposed in the wizard (G-14)', () => {
	it('offers news. alongside mail. so the split is a first-class choice', () => {
		const w = mountForm();
		const labels = w.findAll('button').map((b) => b.text());
		expect(labels).toContain('mail');
		expect(labels).toContain('news');
	});

	it('says the reputation-inheritance rule HERE, not in the docs', () => {
		const note = mountForm().find('[data-testid="stream-subdomain-note"]');
		expect(note.exists()).toBe(true);
		expect(note.text()).toMatch(/does not inherit/i);
		expect(note.text()).toMatch(/own SPF/i);
		expect(note.text()).toMatch(/own DKIM/i);
		expect(note.text()).toMatch(/warm-?up/i);
		expect(note.text()).toMatch(/transactional/i);
	});

	it('is a sending-only note — the tracking context has no streams to split', () => {
		const w = mount(AddDomainForm, {
			global: { plugins: [createTestI18n()], stubs },
			props: { context: 'tracking' as const },
		});
		expect(w.find('[data-testid="stream-subdomain-note"]').exists()).toBe(false);
	});
});

describe('AddDomainForm — subdomain suggestions + apex', () => {
	it('lets a suggestion set the subdomain', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		const sendButton = w.findAll('button').find((b) => b.text() === 'send');
		expect(sendButton).toBeTruthy();
		await sendButton!.trigger('click');
		expect((subInput(w).element as HTMLInputElement).value).toBe('send');
		expect(preview(w).text()).toContain('you@send.example.com');
	});

	it('treats apex ("none") as first-class: previews the bare domain and shows the trade-off note', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		const apexButton = w.findAll('button').find((b) => b.text().includes('none'));
		await apexButton!.trigger('click');
		// Preview is the apex itself, no subdomain.
		expect(preview(w).text()).toContain('you@example.com');
		expect(preview(w).text()).not.toContain('mail.example.com');
		// Trade-off note names shared reputation + SPF merge (record UI lives elsewhere).
		const note = w.find('[data-testid="apex-note"]');
		expect(note.exists()).toBe(true);
		expect(note.text()).toContain('example.com');
		expect(note.text().toLowerCase()).toContain('reputation');
		expect(note.text().toLowerCase()).toContain('spf');
	});

	it('does not show the apex note while a subdomain is set', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		expect(w.find('[data-testid="apex-note"]').exists()).toBe(false);
	});
});

describe('AddDomainForm — paste-a-full-domain round-trip (shared PSL)', () => {
	it('reflows a pasted mail.example.com into domain=example.com + sub=mail', async () => {
		const w = mountForm();
		await domainInput(w).setValue('mail.example.com');
		await domainInput(w).trigger('blur');
		expect((domainInput(w).element as HTMLInputElement).value).toBe('example.com');
		expect((subInput(w).element as HTMLInputElement).value).toBe('mail');
		// Round-trips to the same string it came from.
		expect(preview(w).text()).toContain('you@mail.example.com');
	});

	it('an explicit paste subdomain wins over the current one', async () => {
		const w = mountForm();
		await subInput(w).setValue('post'); // user had chosen post
		await domainInput(w).setValue('news.example.com');
		await domainInput(w).trigger('blur');
		expect((domainInput(w).element as HTMLInputElement).value).toBe('example.com');
		expect((subInput(w).element as HTMLInputElement).value).toBe('news');
		expect(preview(w).text()).toContain('you@news.example.com');
	});

	it('round-trips multi-label subs and co.uk-style suffixes', async () => {
		const w = mountForm();
		await domainInput(w).setValue('a.b.example.co.uk');
		await domainInput(w).trigger('blur');
		expect((domainInput(w).element as HTMLInputElement).value).toBe('example.co.uk');
		expect((subInput(w).element as HTMLInputElement).value).toBe('a.b');
		expect(preview(w).text()).toContain('you@a.b.example.co.uk');
		// Anchor to the shared module — the same split the component relies on.
		const split = trySplitZone('a.b.example.co.uk');
		expect(split?.registrable).toBe('example.co.uk');
		expect(split?.sub).toBe('a.b');
	});
});

describe('AddDomainForm — submit', () => {
	it('emits the apex domain when no subdomain is set', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		const apexButton = w.findAll('button').find((b) => b.text().includes('none'));
		await apexButton!.trigger('click');
		await w.get('form').trigger('submit');
		expect(w.emitted('submit')![0]).toEqual([
			{
				domain: 'example.com',
				returnPathHost: null,
				receivingMode: 'owlat',
				externalReceivingProvider: null,
			},
		]);
	});

	it('rejects an empty domain (required) without emitting', async () => {
		const w = mountForm();
		await w.get('form').trigger('submit');
		expect(w.emitted('submit')).toBeFalsy();
		expect(w.text()).toContain('Enter your domain');
	});

	it('validates the subdomain label with the shared isDnsLabel rule', async () => {
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		await subInput(w).setValue('not_valid'); // underscore is rejected
		await subInput(w).trigger('blur');
		expect(w.emitted('submit')).toBeFalsy();
		await w.get('form').trigger('submit');
		expect(w.emitted('submit')).toBeFalsy();
		expect(w.text().toLowerCase()).toContain('letters, digits and hyphens');
	});
});

describe('AddDomainForm — NS advisory', () => {
	it('clears the stale NS warning the moment the zone changes mid-edit', async () => {
		checkZoneExists.mockResolvedValue({ ok: true, result: false });
		const w = mountForm();
		await domainInput(w).setValue('exmaple.com'); // typo
		await domainInput(w).trigger('blur');
		await flushPromises();
		expect(checkZoneExists).toHaveBeenCalledWith({ domain: 'exmaple.com' });
		const warning = w.find('[data-testid="ns-warning"]');
		expect(warning.exists()).toBe(true);
		expect(warning.text()).toContain('exmaple.com');
		// Editing the domain recomputes the zone — the old verdict must not
		// re-label onto the new zone before the next blur re-checks it.
		await domainInput(w).setValue('example.com');
		expect(w.find('[data-testid="ns-warning"]').exists()).toBe(false);
	});

	it.each([
		['the zone exists', { ok: true, result: true }],
		['DNS gave no answer', { ok: true, result: null }],
		['the check failed', { ok: false }],
	])('stays silent when %s', async (_case, outcome) => {
		checkZoneExists.mockResolvedValue(outcome);
		const w = mountForm();
		await domainInput(w).setValue('example.com');
		await domainInput(w).trigger('blur');
		await flushPromises();
		expect(w.find('[data-testid="ns-warning"]').exists()).toBe(false);
		const options = useBackendOperation.mock.lastCall![1];
		expect(options).toMatchObject({ type: 'action', announce: false });
		expect(options.onError?.({} as never)).toBe(true);
	});
});

describe('AddDomainForm — freemail block still fires (on the combined value)', () => {
	it('blocks a freemail apex and suppresses the preview', async () => {
		const w = mountForm();
		await domainInput(w).setValue('gmail.com');
		const apexButton = w.findAll('button').find((b) => b.text().includes('none'));
		await apexButton!.trigger('click');
		const warning = w.find('[data-testid="freemail-warning"]');
		expect(warning.exists()).toBe(true);
		expect(warning.text()).toContain('gmail.com');
		// A contradicting preview is suppressed.
		expect(preview(w).exists()).toBe(false);
	});

	it('blocks a subdomain under a freemail zone (mail.gmail.com) and gates submit', async () => {
		const w = mountForm();
		await domainInput(w).setValue('gmail.com'); // sub defaults to mail → mail.gmail.com
		expect(w.find('[data-testid="freemail-warning"]').exists()).toBe(true);
		const submitBtn = w.findAll('button').find((b) => b.attributes('type') === 'submit')!;
		expect(submitBtn.attributes('disabled')).toBeDefined();
		await w.get('form').trigger('submit');
		expect(w.emitted('submit')).toBeFalsy();
	});
});
