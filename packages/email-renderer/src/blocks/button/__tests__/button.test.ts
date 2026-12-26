import { describe, it, expect } from 'vitest';
import { renderButtonContent } from '../index';
import { renderEmailHtml } from '../../../renderer';
import type { ButtonBlockContent } from '@owlat/shared';

describe('renderButtonContent', () => {
	it('renders bulletproof button', () => {
		const content: ButtonBlockContent = {
			text: 'Click Me',
			url: 'https://example.com',
			backgroundColor: '#007bff',
			textColor: '#ffffff',
			align: 'center',
			borderRadius: 4,
			paddingX: 24,
			paddingY: 12,
		};
		const result = renderButtonContent(content);
		expect(result).toContain('Click Me');
		expect(result).toContain('href="https://example.com"');
		expect(result).toContain('background-color:#007bff');
		expect(result).toContain('color:#ffffff');
		expect(result).toContain('border-radius:4px');
		expect(result).toContain('text-decoration:none');
		expect(result).toContain('align="center"');
	});

	it('includes mso-padding-alt on td', () => {
		const content: ButtonBlockContent = {
			text: 'Click',
			url: 'https://example.com',
			backgroundColor: '#007bff',
			textColor: '#ffffff',
			align: 'center',
			borderRadius: 4,
			paddingX: 24,
			paddingY: 12,
		};
		const result = renderButtonContent(content);
		expect(result).toContain('mso-padding-alt:12px 24px');
	});

	it('uses full width for full alignment', () => {
		const content: ButtonBlockContent = {
			text: 'Full Width',
			url: 'https://example.com',
			backgroundColor: '#007bff',
			textColor: '#ffffff',
			align: 'full',
			borderRadius: 0,
			paddingX: 24,
			paddingY: 12,
		};
		const result = renderButtonContent(content);
		expect(result).toContain('width="100%"');
		expect(result).toContain('display:block');
		expect(result).not.toContain('display:inline-block');
	});

	it('puts no width on the padded link of a full-width button', () => {
		const result = renderButtonContent({
			text: 'Full Width',
			url: 'https://example.com',
			backgroundColor: '#007bff',
			textColor: '#ffffff',
			align: 'full',
			borderRadius: 0,
			paddingX: 24,
			paddingY: 12,
		});
		const link = /<a [^>]*style="([^"]*)"/.exec(result)![1]!;
		expect(link).toContain('padding:12px 24px');
		expect(link).not.toMatch(/(?:^|;)width:|box-sizing/);
	});

	it('keeps an explicit padding of 0', () => {
		const result = renderButtonContent({
			text: 'Flush',
			url: 'https://example.com',
			backgroundColor: '#007bff',
			textColor: '#ffffff',
			align: 'center',
			borderRadius: 0,
			paddingX: 0,
			paddingY: 0,
		});
		// The anchor and the Outlook cell both keep the 0.
		expect(result).toContain('mso-padding-alt:0px 0px');
		expect(result.match(/[;"]padding:0px 0px;/g)).toHaveLength(2);
	});

	it('uses inline-block for non-full alignment', () => {
		const content: ButtonBlockContent = {
			text: 'Normal',
			url: 'https://example.com',
			backgroundColor: '#007bff',
			textColor: '#ffffff',
			align: 'center',
			borderRadius: 4,
			paddingX: 24,
			paddingY: 12,
		};
		const result = renderButtonContent(content);
		expect(result).toContain('display:inline-block');
	});
});

describe('the corners of a button with a border', () => {
	const render = (content: Partial<ButtonBlockContent>): string =>
		renderEmailHtml([
			{
				id: 'b',
				type: 'button',
				content: {
					text: 'Order',
					url: 'https://example.com',
					backgroundColor: '#007bff',
					textColor: '#ffffff',
					align: 'center',
					borderRadius: 8,
					buttonBorderWidth: 2,
					paddingX: 24,
					paddingY: 12,
					...content,
				},
			},
		]);
	const tableStyle = (html: string): string | undefined =>
		/<table [^>]* style="([^"]*)">\s*<tr>\s*<td style="[^"]*border-radius:8px/.exec(html)?.[1];

	// Browsers ignore `border-radius` on a cell with collapsed borders. The reset
	// is `!important`, so only an inline `!important` outranks it.
	it('are round, because its table keeps separate borders', () => {
		expect(tableStyle(render({}))).toBe('border-collapse:separate!important');
	});

	it.each([{ borderRadius: 0 }, { buttonBorderWidth: 0 }, { buttonBorderStyle: 'none' as const }])(
		'need no separate borders with %o',
		(content) => {
			expect(render(content)).not.toContain('border-collapse:separate');
		}
	);
});

/** What Outlook on Windows parses: its own conditional blocks, without the ones hidden from it. */
const asOutlook = (html: string): string =>
	html
		.replace(/<!--\[if !mso\]><!-->[\s\S]*?<!--<!\[endif\]-->/g, '')
		.replace(/<!--\[if mso\]>([\s\S]*?)<!\[endif\]-->/g, '$1');

describe('button in Outlook on Windows', () => {
	const base: ButtonBlockContent = {
		text: 'Click here',
		url: 'https://example.com/a?b=1&c=2',
		backgroundColor: '#007bff',
		textColor: '#ffffff',
		align: 'center',
		borderRadius: 8,
		paddingX: 24,
		paddingY: 12,
	};
	const render = (overrides: Partial<ButtonBlockContent>, availableWidth = 600): string =>
		asOutlook(renderButtonContent({ ...base, ...overrides }, { availableWidth }));
	const shapeSize = (html: string): number[] => {
		const [, width, height] =
			/<v:roundrect[^>]* style="width:(\d+)px;height:(\d+)px;v-text-anchor:middle"/.exec(html) ??
			[];
		return [Number(width), Number(height)];
	};
	const cellWidth = (html: string): string | undefined =>
		/<table width="(\d+)" [^>]*><tr><td align="center" valign="middle"/.exec(html)?.[1];

	it('sizes a button without a known width by a padded cell', () => {
		const html = render({});
		expect(html).not.toContain('v:roundrect');
		expect(html).toContain('bgcolor="#007bff"');
		expect(html).toContain('padding:12px 24px;mso-padding-alt:12px 24px');
		expect(cellWidth(html)).toBeUndefined();
	});

	it.each([
		['left', 'left'],
		['center', 'center'],
		['right', 'right'],
		['full', 'center'],
	] as const)('places align %s through the cell around the button', (align, expected) => {
		for (const buttonWidth of [undefined, '200px']) {
			expect(render({ align, buttonWidth })).toMatch(
				new RegExp(`^<table width="100%"[^>]*><tr><td align="${expected}">`)
			);
		}
	});

	it('gives the shape a width and a height', () => {
		// 200px plus the padding, as in other clients; 19px line plus the padding.
		expect(shapeSize(render({ buttonWidth: '200px' }))).toEqual([248, 43]);
	});

	it('keeps the border inside the outer size of the shape', () => {
		const html = render({ align: 'full', buttonBorderWidth: 4, buttonBorderColor: '#111111' });
		expect(shapeSize(html)).toEqual([596, 47]);
		expect(html).toContain('strokeweight="4px" strokecolor="#111111"');
	});

	it('takes full and percentage widths from the available width', () => {
		expect(shapeSize(render({ align: 'full' }, 276))[0]).toBe(276);
		expect(shapeSize(render({ buttonWidth: '50%' }, 552))[0]).toBe(276);
		expect(cellWidth(render({ buttonWidth: '50%', borderRadius: 0 }, 552))).toBe('276');
	});

	it('uses a cell that can grow when the label may not fit on one line', () => {
		for (const text of ['Hello {{first_name}}', 'A label that is far too long for its width']) {
			const html = render({ text, buttonWidth: '120px' });
			expect(html).not.toContain('v:roundrect');
			expect(cellWidth(html)).toBe('168');
		}
	});

	it('states the corner radius as a share of the height, at most a full round', () => {
		expect(render({ buttonWidth: '200px' })).toContain('arcsize="19%"');
		expect(render({ buttonWidth: '200px', borderRadius: 999 })).toContain('arcsize="50%"');
	});

	it.each([
		['to bottom', 180],
		['to right', 270],
		['to top', 0],
		['to bottom right', 225],
		['135deg', 225],
		['-90deg', 90],
		['', 180],
	])('turns the gradient direction "%s" into the VML angle %i', (direction, angle) => {
		const html = render({
			align: 'full',
			backgroundGradient: {
				direction,
				stops: [
					{ color: '#0000ff', position: 100 },
					{ color: '#ff0000', position: 0 },
				],
			},
		});
		expect(html).toContain(
			`<v:fill type="gradient" color="#ff0000" color2="#0000ff" angle="${angle}" />`
		);
	});

	it('leaves a transparent shape unfilled', () => {
		const html = render({ align: 'full', backgroundColor: 'transparent', buttonBorderWidth: 1 });
		expect(html).toContain('filled="false"');
		expect(html).not.toContain('fillcolor');
	});

	it('writes the link once outside the conditional comments and repeats it on the shape', () => {
		const html = renderButtonContent({ ...base, align: 'full' });
		const href = 'href="https://example.com/a?b=1&amp;c=2"';
		expect(html.split(href)).toHaveLength(3);
		expect(html.replace(/<!--[\s\S]*?-->/g, '').split(`<a ${href}`)).toHaveLength(2);
		expect(asOutlook(html).split(`<a ${href}`)).toHaveLength(2);
	});

	it('uses the theme font and explicit text sizes at root and in a column', () => {
		const button = { id: 'b', type: 'button' as const, content: base as never };
		const anchorStyle = (html: string) => /class="owlat-button" style="([^"]*)"/.exec(html)?.[1];
		const options = { theme: { fontFamily: 'Georgia, serif' } };
		const root = renderEmailHtml([button], options);
		const nested = renderEmailHtml(
			[
				{
					id: 'c',
					type: 'columns',
					content: { columnCount: 2, ratio: 'equal', columns: [[button], []] },
				} as never,
			],
			options
		);
		expect(anchorStyle(nested)).toBe(anchorStyle(root));
		expect(anchorStyle(root)).toContain(
			'font-size:16px;line-height:normal;font-family:Georgia, serif;font-weight:400'
		);
		expect(asOutlook(root)).toContain(
			'font-family:Georgia, serif;font-size:16px;line-height:19px;mso-line-height-rule:exactly'
		);
	});
});
