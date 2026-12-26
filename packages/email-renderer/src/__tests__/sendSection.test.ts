import { describe, expect, it } from 'vitest';
import { renderSendSection } from '../sendSection';
import { simulateEmailClient } from '../simulators/simulate';
import { getContrastRatio } from '../validators';
import { measureOutlookLayout, overflowingBoxes } from './outlookLayout';

const layout = { width: 600, fontFamily: `Verdana, "Helvetica Neue"`, backgroundColor: '#ffffff' };
const style = { fontSize: 12, padding: '16px 24px', ruleAbove: { spacing: 32 } };

/** The section on `backgroundColor`, with its text colour as the content. */
const section = (backgroundColor: string) =>
	renderSendSection({ ...layout, backgroundColor }, style, (color) => `[${color}]`);

const textColor = (html: string) => /\[(#[0-9a-f]{6})\]/.exec(html)![1]!;

describe('renderSendSection', () => {
	it('keeps its text readable on every background', () => {
		const steps = ['0', '3', '5', '7', '9', 'c', 'f'];
		const backgrounds = steps.flatMap((r) =>
			steps.flatMap((g) => steps.map((b) => `#${r}${g}${b}`))
		);
		const unreadable = backgrounds.filter(
			(background) => getContrastRatio(textColor(section(background)), background) < 4.5
		);
		expect(unreadable).toEqual([]);
	});

	it.each(['transparent', 'navy', 'rgb(0, 0, 0)', ''])(
		'draws on white when the background is "%s"',
		(background) => {
			expect(section(background)).toBe(section('#ffffff'));
		}
	);

	it('gives its links the dark link colour in Outlook.com', () => {
		const html = renderSendSection(layout, style, () => '<a href="https://example.com">x</a>');
		expect(html).toContain('<a href="https://example.com" class="owlat-link">x</a>');
	});

	it('is as wide as the email in Outlook on Windows', () => {
		const html = `<body>${section('#ffffff')}</body>`;
		const boxes = measureOutlookLayout(html, 1200);
		expect(overflowingBoxes(boxes)).toEqual([]);
		// The page background, the content width, and the cell's table filling it.
		expect(boxes.map(({ width }) => width)).toEqual([1200, 600, 600]);
	});

	it.each(['outlookDesktop', 'gmailOtherAccount', 'yahooMail'] as const)(
		'keeps its spacing, font and colour in %s',
		(client) => {
			const { html } = simulateEmailClient(section('#101820'), client);
			expect(html).toContain('padding:16px 24px');
			expect(html).toContain('padding-top:32px');
			expect(html).toContain('font-family:Verdana, &quot;Helvetica Neue&quot;');
			expect(html).toContain(`color:${textColor(html)}`);
			expect(html).toContain('background-color:#101820');
		}
	);
});
