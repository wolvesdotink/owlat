import { describe, it, expect } from 'vitest';
import { SENT_PREVIEW_PANES, isEmptyPlainText, sentPreviewSrcdoc } from '../postboxSentPreview';
import { buildSentPreview } from '../postboxSentPreviewRender';
import { renderDraftBodies } from '@owlat/email-renderer';
import { createTestI18n } from '~/__tests__/i18n';

const ORIGIN = 'https://mail.example.com';
const SETTINGS = { assetBaseUrl: ORIGIN, isLightOnly: false };

// The panes carry catalog KEYS, not copy — the component resolves them.
const { t } = createTestI18n().global;

describe('SENT_PREVIEW_PANES', () => {
	it('names the three parts in the order they are shown', () => {
		expect(SENT_PREVIEW_PANES.map((p) => p.id)).toEqual(['html', 'plain', 'dark']);
	});

	it('has a translation for every pane label', () => {
		for (const pane of SENT_PREVIEW_PANES) {
			expect(t(pane.labelKey)).not.toBe(pane.labelKey);
		}
	});
});

describe('buildSentPreview', () => {
	const draft = {
		composerMode: 'simple',
		bodyHtml: '<p>Hi Ines,</p><p>Numbers attached.</p>',
		subject: 'Invoice 4471',
	};

	it('derives the HTML, the real plain-text alternative and a dark rendering', () => {
		const preview = buildSentPreview(draft, SETTINGS);
		expect(preview.html).toContain('Numbers attached.');
		expect(preview.text).toContain('Numbers attached.');
		expect(preview.text).not.toMatch(/<[a-z]/i);
		expect(preview.dark).not.toBe(preview.html);
	});

	it('shows the document the send builds, byte for byte', () => {
		const design = {
			composerMode: 'full',
			bodyBlocks: JSON.stringify([
				{
					id: 's',
					type: 'social',
					content: { links: [{ enabled: true, platform: 'github', url: ORIGIN }] },
				},
			]),
		};
		for (const source of [draft, design]) {
			expect(buildSentPreview(source, SETTINGS).html).toBe(
				renderDraftBodies(source, SETTINGS).html
			);
		}
		expect(buildSentPreview(design, SETTINGS).html).toContain(`src="${ORIGIN}/social-icons/`);
	});
});

describe('buildSentPreview with a light-only brand kit', () => {
	const settings = { ...SETTINGS, isLightOnly: true };

	it('shows a design the same in a dark client', () => {
		const design = {
			composerMode: 'full',
			bodyBlocks: JSON.stringify([
				{ id: 'b', type: 'button', content: { text: 'Pay', url: ORIGIN } },
			]),
			subject: 'Invoice 4471',
		};
		const preview = buildSentPreview(design, settings);
		expect(preview.html).toContain('content="light only"');
		expect(preview.dark).toBe(preview.html);
	});

	it('leaves a plain mail alone', () => {
		const draft = { composerMode: 'simple', bodyHtml: '<p>Hi</p>', subject: 'Invoice 4471' };
		expect(buildSentPreview(draft, settings)).toEqual(buildSentPreview(draft, SETTINGS));
	});
});

describe('buildSentPreview with pasted images (#1301)', () => {
	// What a paste leaves in the body: a marked image with no src.
	const draft = {
		composerMode: 'simple',
		bodyHtml:
			'<p>Our logo:</p><p><img data-inline-cid="logo@owlat" alt="logo.png" style="max-width: 100%; height: auto;"></p>',
	};
	const url = 'https://api.owlat.example/sealed-blob?id=s1&ct=image%2Fpng&exp=1&sig=x';
	const urls = new Map([['logo@owlat', url]]);
	const imgOf = (html: string) => /<img\b[^>]*>/.exec(html)?.[0] ?? '';

	it('shows each one from the URL the editor has for its part, light and dark', () => {
		const preview = buildSentPreview(draft, SETTINGS, (cid) => urls.get(cid));
		const escaped = url.replace(/&/g, '&amp;');
		expect(imgOf(preview.html)).toContain(`src="${escaped}"`);
		expect(imgOf(preview.dark)).toContain(`src="${escaped}"`);
		expect(imgOf(preview.html)).toContain('alt="logo.png"');
		expect(preview.html).not.toContain('data-inline-cid');
	});

	it('loads it under the frame policy: the proxy URL is https', () => {
		const srcdoc = sentPreviewSrcdoc(
			buildSentPreview(draft, SETTINGS, (cid) => urls.get(cid)).html
		);
		expect(srcdoc).toMatch(/img-src https: data:;/);
		expect(new URL(url).protocol).toBe('https:');
	});

	it('shows the ones inside a design the same way', () => {
		const part = 'a1@owlat.inline';
		const design = {
			composerMode: 'full',
			bodyBlocks: JSON.stringify([
				{
					id: 't',
					type: 'text',
					content: { html: `<p>Logo</p><img src="cid:${part}" alt="Logo">` },
				},
			]),
		};
		const preview = buildSentPreview(design, SETTINGS, (cid) => (cid === part ? url : undefined));
		expect(imgOf(preview.html)).toContain(`src="${url.replace(/&/g, '&amp;')}"`);
		expect(imgOf(buildSentPreview(design, SETTINGS).html)).not.toContain('src=');
	});

	it('leaves one whose URL is not known yet without a src', () => {
		const preview = buildSentPreview(draft, SETTINGS, () => undefined);
		expect(imgOf(preview.html)).not.toContain('src=');
		expect(imgOf(preview.html)).toContain('alt="logo.png"');
	});

	it('derives the same plain-text part with or without the URLs', () => {
		expect(buildSentPreview(draft, SETTINGS, (cid) => urls.get(cid)).text).toBe(
			buildSentPreview(draft, SETTINGS).text
		);
	});
});

describe('sentPreviewSrcdoc', () => {
	it('puts the CSP meta first inside the head', () => {
		const out = sentPreviewSrcdoc(
			'<!doctype html><html><head><title>x</title></head><body>b</body></html>'
		);
		expect(out).toContain('Content-Security-Policy');
		expect(out.indexOf('Content-Security-Policy')).toBeLessThan(out.indexOf('<title>'));
		expect(out).toMatch(/default-src 'none'/);
		// Scripts are not in the allowlist at all.
		expect(out).not.toMatch(/script-src/);
	});

	it('still applies the policy to a fragment with no head', () => {
		const out = sentPreviewSrcdoc('<p>bare</p>');
		expect(out.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
		expect(out).toContain('<p>bare</p>');
	});
});

describe('isEmptyPlainText', () => {
	it('treats a whitespace-only alternative as empty', () => {
		expect(isEmptyPlainText('   \n\t ')).toBe(true);
		expect(isEmptyPlainText('')).toBe(true);
		expect(isEmptyPlainText('Hi')).toBe(false);
	});
});
