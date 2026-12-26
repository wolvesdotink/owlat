/**
 * THE DRAFT THAT KNOWS NO PROVIDER.
 *
 * Three facts the shared relay draft used to state by naming vendors, and now
 * reads off the catalog — each pinned here against what the shipped surfaces
 * showed, because all three are operator-visible:
 *
 *  - the PICKER: which transports are offered, what they are called, and in what
 *    order (a reordered radio list is a changed screen);
 *  - the PROBE: which transports can be checked before they are applied, which
 *    is the difference between a "Test credentials" button and a line of copy
 *    explaining why there isn't one;
 *  - the REDACTION LIST: which values must never reach the screen or a log.
 */
import { describe, expect, it, vi } from 'vitest';
import {
	CORE_SEND_PROVIDER_CATALOG_ENTRIES,
	OWN_SEND_PROVIDER_KIND,
	coreSendProviderCatalogEntry,
} from '@owlat/shared/sendProviderCatalog';
import {
	RELAY_PROVIDER_OPTIONS,
	TRANSPORT_EDITOR_PROVIDER_OPTIONS,
	useRelayCredentialDraft,
} from '../useRelayCredentialDraft';
import { hostPortFieldFor } from '../setupWizardCredentials';

describe('the transport picker', () => {
	it('offers the relays in the order the shipped screens listed them', () => {
		expect(RELAY_PROVIDER_OPTIONS.map((option) => option.value)).toEqual([
			'ses',
			'smtp',
			'resend',
			'mandrill',
			'emailit',
		]);
	});

	it('leads the editor with the own arm and never offers it as a relay', () => {
		expect(TRANSPORT_EDITOR_PROVIDER_OPTIONS[0]?.value).toBe(OWN_SEND_PROVIDER_KIND);
		expect(RELAY_PROVIDER_OPTIONS.map((o) => o.value)).not.toContain(OWN_SEND_PROVIDER_KIND);
	});

	it('offers every catalog kind exactly once, so a new provider cannot go missing', () => {
		expect([...TRANSPORT_EDITOR_PROVIDER_OPTIONS].map((o) => o.value).sort()).toEqual(
			[...CORE_SEND_PROVIDER_CATALOG_ENTRIES].map((entry) => entry.kind).sort()
		);
	});

	it('takes every RELAY’s label from the catalog, not from a second copy', () => {
		for (const option of RELAY_PROVIDER_OPTIONS) {
			// A catalog label is display text, not a message key: the picker renders
			// it as-is, and no relay carries a `labelKey` that would replace it.
			expect(option.label).toBe(coreSendProviderCatalogEntry(option.value)?.label);
			expect(option.labelKey).toBeUndefined();
		}
	});
});

describe('the pre-apply handshake is a declared capability', () => {
	it.each(CORE_SEND_PROVIDER_CATALOG_ENTRIES.map((entry) => entry.kind))(
		'offers a live check for %s only when its entry declares a setup probe',
		(kind) => {
			const draft = useRelayCredentialDraft(kind);
			expect(draft.canValidateLive.value).toBe(
				coreSendProviderCatalogEntry(kind)?.setupProbe !== undefined
			);
		}
	);

	it('answers null rather than posting a body it cannot build', async () => {
		const draft = useRelayCredentialDraft(OWN_SEND_PROVIDER_KIND);
		await expect(draft.validateLive()).resolves.toBeNull();
	});

	it('probes the port the env patch will actually write', async () => {
		// A blank port means the descriptor's declared default in BOTH places, or
		// the operator tests one endpoint and deploys another.
		const bodies: Record<string, unknown>[] = [];
		vi.stubGlobal(
			'$fetch',
			vi.fn(async (_url: string, options: { body: Record<string, unknown> }) => {
				bodies.push(options.body);
				return { ok: true, message: 'ok' };
			})
		);
		const draft = useRelayCredentialDraft('smtp');
		draft.credentialValues['SMTP_RELAY_PORT'] = '   ';
		await draft.validateLive();
		expect((bodies[0]!['smtp'] as { port: number }).port).toBe(
			Number(hostPortFieldFor('smtp')?.portDefault)
		);

		draft.credentialValues['SMTP_RELAY_PORT'] = '2525';
		await draft.validateLive();
		expect((bodies[1]!['smtp'] as { port: number }).port).toBe(2525);
		// NOT `unstubAllGlobals`: the shared setup file installs Vue's reactivity
		// primitives as globals, and clearing every stub would take those with it.
	});
});

describe('the draft’s state', () => {
	it('seeds every kind’s fields at once, so switching provider keeps what was typed', () => {
		const draft = useRelayCredentialDraft('resend');
		draft.credentialValues['RESEND_API_KEY'] = 're_live_1';
		draft.provider.value = 'ses';
		expect(draft.credentialValues['RESEND_API_KEY']).toBe('re_live_1');
		expect(draft.credentialValues['AWS_SES_REGION']).toBe('us-east-1');
	});

	it('seeds from values a surface already holds, and picks the preset their host names', () => {
		// The setup wizard re-opens its email step from the env it collected, so a
		// step the operator returns to shows what they entered — for a named relay,
		// on that relay's preset rather than on the first one.
		const draft = useRelayCredentialDraft('smtp', {
			SMTP_RELAY_HOST: 'smtp.postmarkapp.com',
			SMTP_RELAY_USERNAME: 'postmaster',
			RESEND_API_KEY: 're_live_1',
			UNRELATED: 'ignored',
		});
		expect(draft.preset.value).toBe('postmark');
		expect(draft.credentialValues['SMTP_RELAY_USERNAME']).toBe('postmaster');
		expect(draft.credentialValues['RESEND_API_KEY']).toBe('re_live_1');
		expect(draft.credentialValues['UNRELATED']).toBeUndefined();
		// A declared default still fills a variable the seed does not hold.
		expect(draft.credentialValues['AWS_SES_REGION']).toBe('us-east-1');
	});

	it('seeds a host no preset names onto the hand-entered endpoint', () => {
		const draft = useRelayCredentialDraft('smtp', { SMTP_RELAY_HOST: 'relay.acme.test' });
		expect(draft.preset.value).toBe('custom');
		expect(draft.credentialValues['SMTP_RELAY_HOST']).toBe('relay.acme.test');
	});

	it('seeds the first preset when nothing names a host', () => {
		expect(useRelayCredentialDraft('smtp').preset.value).toBe('mailgun');
	});

	it('drops every secret the catalog declares, for every kind, in one call', () => {
		const draft = useRelayCredentialDraft('resend');
		draft.credentialValues['RESEND_API_KEY'] = 're_live_1';
		draft.credentialValues['AWS_SES_SECRET_ACCESS_KEY'] = 'ses-secret';
		draft.credentialValues['MANDRILL_API_KEY'] = 'md-1';
		draft.credentialValues['SMTP_RELAY_PASSWORD'] = 'pw';
		draft.credentialValues['AWS_SES_ACCESS_KEY_ID'] = 'AKIA';

		expect(draft.enteredSecrets.value.filter((value) => value !== '')).toHaveLength(4);
		draft.clearEnteredSecrets();
		expect(draft.enteredSecrets.value.every((value) => value === '')).toBe(true);
		// A non-secret is NOT cleared: the operator would have to retype a region
		// they never entered a secret into.
		expect(draft.credentialValues['AWS_SES_ACCESS_KEY_ID']).toBe('AKIA');
	});

	it('prefills the whole endpoint when a preset is chosen, and frees it on custom', async () => {
		const draft = useRelayCredentialDraft('smtp');
		draft.credentialValues['SMTP_RELAY_HOST'] = 'smtp.typed.test';
		draft.preset.value = 'postmark';
		await Promise.resolve();
		expect(draft.credentialValues['SMTP_RELAY_HOST']).toBe('smtp.postmarkapp.com');

		draft.preset.value = 'custom';
		await Promise.resolve();
		// Custom declares no host, so the operator's value is left alone.
		expect(draft.credentialValues['SMTP_RELAY_HOST']).toBe('smtp.postmarkapp.com');
	});

	it('offers the endpoint presets only for a kind whose descriptor has them', () => {
		expect(useRelayCredentialDraft('smtp').presetOptions.value.length).toBeGreaterThan(0);
		expect(useRelayCredentialDraft('resend').presetOptions.value).toEqual([]);
	});
});
