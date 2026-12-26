import { describe, expect, it } from 'vitest';
import { forceColorScheme, renderEmailHtml } from '../index';

const html = renderEmailHtml([
	{
		id: 'b-text',
		type: 'text',
		content: { html: '<p>Hello</p>', blockType: 'paragraph', fontSize: 14, textColor: '#374151' },
	},
] as Parameters<typeof renderEmailHtml>[0]);

describe('forceColorScheme', () => {
	it('applies the email’s own dark rules for dark, and drops them for light', () => {
		expect(html).toContain('@media (prefers-color-scheme:dark){');
		const dark = forceColorScheme(html, 'dark');
		expect(dark).toContain('@media (min-width:0){');
		expect(dark).not.toContain('prefers-color-scheme');
		const light = forceColorScheme(html, 'light');
		expect(light).toContain('@media (max-width:0){');
		expect(light).not.toContain('prefers-color-scheme');
	});

	it('also follows the conditions authors combine in custom CSS', () => {
		const css = '@media screen and ( prefers-color-scheme: Light ){a{color:red}}';
		expect(forceColorScheme(css, 'dark')).toBe('@media screen and (max-width:0){a{color:red}}');
		expect(forceColorScheme(css, 'light')).toBe('@media screen and (min-width:0){a{color:red}}');
	});

	it('changes nothing else', () => {
		expect(forceColorScheme(html, 'dark').replace('@media (min-width:0){', '')).toBe(
			html.replace('@media (prefers-color-scheme:dark){', '')
		);
	});
});

describe('a light-only email', () => {
	const colored = [
		{
			id: 'b-text',
			type: 'text',
			content: {
				html: '<p>Hello <a href="https://example.com">there</a> <mark>now</mark></p>',
				blockType: 'paragraph',
				fontSize: 14,
				textColor: '#374151',
				backgroundColor: '#eef2ff',
				darkBackgroundColor: '#1e1b4b',
				darkTextColor: '#e0e7ff',
			},
		},
		{
			id: 'b-image',
			type: 'image',
			content: {
				src: 'https://example.com/logo.png',
				darkSrc: 'https://example.com/logo-dark.png',
				alt: 'Example',
				width: 50,
				align: 'center',
			},
		},
		{
			id: 'b-container',
			type: 'container',
			content: {
				backgroundColor: '#ffffff',
				items: [
					{
						id: 'b-button',
						type: 'button',
						content: {
							text: 'Open',
							url: 'https://example.com',
							backgroundColor: '#c4785a',
							textColor: '#ffffff',
							darkBackgroundColor: '#7c2d12',
						},
					},
					{
						id: 'b-nested',
						type: 'container',
						content: {
							darkBackgroundColor: '#14532d',
							items: [{ id: 'b-line', type: 'divider', content: { color: '#cccccc' } }],
						},
					},
					{
						id: 'b-social',
						type: 'social',
						content: {
							align: 'center',
							links: [
								{
									platform: 'github',
									url: 'https://example.com',
									enabled: true,
									darkIconUrl: 'https://example.com/icon-dark.png',
								},
							],
						},
					},
				],
			},
		},
	] as unknown as Parameters<typeof renderEmailHtml>[0];
	const render = (options: Parameters<typeof renderEmailHtml>[1]) =>
		renderEmailHtml(colored, options);

	it('says so and carries no dark style of any client', () => {
		const dark = render({});
		const traces = ['logo-dark.png', 'icon-dark.png', '#1e1b4b', '#14532d'];
		for (const trace of ['prefers-color-scheme', 'data-ogsc', ...traces]) {
			expect(dark).toContain(trace);
		}
		const light = render({ isLightOnly: true });
		expect(light).toContain('<meta name="color-scheme" content="light only">');
		expect(light).toContain('<meta name="supported-color-schemes" content="light only">');
		expect(light).toContain('color-scheme:light only');
		expect(light).not.toMatch(
			/prefers-color-scheme|data-ogs|light dark|logo-dark\.png|icon-dark\.png|owlat-dark-box|#1e1b4b|#14532d|#e0e7ff|#7c2d12|--dark-/
		);
		expect(light).toContain('logo.png');
		expect(light).toContain('#eef2ff');
		expect(forceColorScheme(light, 'dark')).toBe(light);
	});

	it('follows the theme unless the email chooses for itself', () => {
		const theme = {
			primaryColor: '#c4785a',
			fontFamily: 'Arial, sans-serif',
			backgroundColor: '#ffffff',
		};
		const lightTheme = { ...theme, isLightOnly: true };
		expect(render({ theme: lightTheme })).toBe(render({ theme, isLightOnly: true }));
		expect(render({ theme: lightTheme, isLightOnly: false })).toBe(render({ theme }));
	});

	it('stays light in a dark preview', () => {
		expect(render({ isLightOnly: true, darkMode: true })).toBe(render({ isLightOnly: true }));
	});
});
