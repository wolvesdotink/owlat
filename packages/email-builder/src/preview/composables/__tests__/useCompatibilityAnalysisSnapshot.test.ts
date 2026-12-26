import { describe, it, expect, afterEach, vi } from 'vitest';
import { renderEmailHtml } from '@owlat/email-renderer';
import type { EditorBlock } from '../../../types';
import { emailClients } from '../../data/clients';

/**
 * The web CSP blocks caniemail.com, so the analysis must not need
 * it. With the network refused and nothing cached, the real bundled snapshot
 * still drives the findings (no mocks of the data here).
 */
afterEach(() => {
	vi.unstubAllGlobals();
});

describe('what the analysis reports about an email as rendered', () => {
	const analyze = async (clientId: string, blocks: unknown[], customCss = '') => {
		const { useCompatibilityAnalysis } = await import('../useCompatibilityAnalysis');
		const html = renderEmailHtml(blocks as EditorBlock[], { customCss });
		const result = await useCompatibilityAnalysis().analyzeHtml(html, {
			clients: [emailClients.find((c) => c.id === clientId)!],
		});
		return result!.issues.map((issue) => issue.feature);
	};
	const text = {
		id: 't',
		type: 'text',
		content: { html: 'Hello', blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
	};

	it.each(emailClients.map((c) => c.id))('%s: nothing about a plain text email', async (id) => {
		expect(await analyze(id, [text])).toEqual([]);
	});

	it('names what the author’s own CSS loses in the selected client', async () => {
		const css = '@media (max-width:400px){.a{transform:none}}.b:hover{color:red}';
		expect(await analyze('gmail-webmail', [text], css)).toEqual(['css-transform']);
		expect(await analyze('apple-mail-ios', [text], css)).toEqual([]);
		expect((await analyze('outlook-windows', [text], css)).sort()).toEqual([
			'css-at-media',
			'css-pseudo-class-hover',
			'css-transform',
		]);
	});
});

describe('clients Can I Email knows less about', () => {
	const analyze = async (clientId: string, html: string) => {
		const { useCompatibilityAnalysis } = await import('../useCompatibilityAnalysis');
		const client = emailClients.find((c) => c.id === clientId)!;
		return (await useCompatibilityAnalysis().analyzeHtml(html, { clients: [client] }))!;
	};

	it('says that GMX and WEB.DE on the web and La Poste drop style blocks', async () => {
		const html = '<style>.a{color:red}</style><p class="a">Hello</p>';
		for (const id of ['gmx-webmail', 'web-de-webmail', 'laposte-webmail']) {
			expect((await analyze(id, html)).issues.map((issue) => issue.feature)).toEqual([
				'html-style',
			]);
		}
		expect((await analyze('gmx-ios', html)).issues).toEqual([]);
	});

	it('names the used features nobody has tested, instead of passing them', async () => {
		const html = '<p style="transition:none;text-align:center">Hello</p>';
		const report = await analyze('gmx-ios', html);
		expect(report.issues).toEqual([]);
		expect(report.untestedFeatures).toEqual(['transition']);
		expect((await analyze('apple-mail-ios', html)).untestedFeatures).toEqual([]);
	});
});

describe('useCompatibilityAnalysis with the bundled Can I Email snapshot', () => {
	it('reports snapshot-backed findings for Outlook (Windows) with the network refused', async () => {
		const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
		vi.stubGlobal('fetch', fetchMock);
		vi.resetModules();
		const { useCompatibilityAnalysis } = await import('../useCompatibilityAnalysis');
		const { analyzeHtml } = useCompatibilityAnalysis();
		const outlookWindows = emailClients.find((c) => c.id === 'outlook-windows')!;

		const result = await analyzeHtml('<div style="border-radius: 8px">Hello</div>', {
			clients: [outlookWindows],
		});

		expect(fetchMock).not.toHaveBeenCalled();
		const features = result!.issues.map((i) => i.feature);
		expect(features).not.toContain('caniemail-data');
		const borderRadius = result!.issues.find((i) => i.feature === 'css-border-radius');
		expect(borderRadius?.clients).toEqual(['Outlook (Windows)']);
		expect(borderRadius?.cssProperty).toBe('border-radius');
	});
});
