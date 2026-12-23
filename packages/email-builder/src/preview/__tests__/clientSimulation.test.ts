import { describe, expect, it } from 'vitest';
import { renderEmailHtml } from '@owlat/email-renderer';
import type { EditorBlock } from '../../types';
import { applyClientSimulation } from '../clientSimulation';
import { emailClients } from '../data/clients';

const client = (id: string) => emailClients.find((entry) => entry.id === id)!;

const html = renderEmailHtml(
	[
		{
			id: 't',
			type: 'text',
			content: { html: 'Hello', blockType: 'paragraph', fontSize: 16, textColor: '#333333' },
		},
	] as EditorBlock[],
	{ customCss: '.a{color:red}' }
);
const DARK_RULE = 'background-color:#121212!important';

describe('applyClientSimulation', () => {
	it.each([
		['gmail-webmail', false],
		['yahoo-webmail', false],
		['thunderbird-desktop', false],
		['outlook-windows', false],
		['apple-mail-ios', true],
		['outlook-webmail', true],
		['samsung-email-android', true],
	])('%s in dark mode shows the dark rules: %s', (id, dark) => {
		const shown = applyClientSimulation(html, client(id), true).html;
		expect(shown.includes('@media (min-width:0)') && shown.includes(DARK_RULE)).toBe(dark);
	});

	it('shows no client the dark rules in light mode', () => {
		for (const entry of emailClients) {
			const shown = applyClientSimulation(html, entry, false).html;
			expect(shown).not.toContain('prefers-color-scheme');
			expect(shown).not.toContain('@media (min-width:0)');
		}
	});

	it('tells the Gmail app with another account from the one with a Google account', () => {
		expect(applyClientSimulation(html, client('gmail-android')).html).toContain('.a{color:red}');
		expect(applyClientSimulation(html, client('gmail-other-account')).droppedStyles).toEqual([
			'account',
		]);
	});

	it('returns the email as it is for a family it has no simulator for', () => {
		const unknown = { ...client('hey-webmail'), id: 'aol', family: 'aol' as const };
		expect(applyClientSimulation(html, unknown).html).toBe(html);
	});
});
