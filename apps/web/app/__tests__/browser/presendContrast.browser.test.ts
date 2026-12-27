/**
 * The contrast checks read the Blocks and never lay the email out. Here their
 * findings are held against the colours a mail client paints, in light mode and
 * as one that follows the dark styles, so they neither miss a text nor report a
 * readable one.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_THEME, moduleFor } from '@owlat/email-renderer';
import type { BlockType, EditorBlock, EmailTheme } from '@owlat/shared';
import { parseCssColor, toCss } from '@owlat/shared/cssColor';
import { DEFAULT_EMAIL_THEME } from '@owlat/shared/emailDefaults';
import { darkContrastItems, lightContrastItems } from '~/lib/presendChecks/contrast';
import { WCAG_AA_CONTRAST } from '~/lib/presendChecks/types';
import { showEmail, textContrasts } from './emailLayout';

type Content = Record<string, unknown>;

let ids = 0;
/** A block as the editor inserts it, with `content` on top. */
const block = (type: BlockType, content: Content): EditorBlock =>
	({
		id: `b${++ids}`,
		type,
		content: { ...moduleFor(type)!.createDefault!(DEFAULT_EMAIL_THEME), ...content },
	}) as EditorBlock;

const url = 'https://example.com';
const NAVY = '#1e3a8a';
const PALE = '#fef3c7';
/** Colours of a block's own that are hard to read on a light, a dark or any surface. */
const INKS = ['#1f2937', '#dddddd', '#808080'];

/** Every block that writes text in a colour the check knows, with `ink` where it has one. */
const BLOCKS: Record<string, (ink: string) => [BlockType, Content]> = {
	text: (ink) => ['text', { html: 'Text', textColor: ink }],
	'see-through button': (ink) => [
		'button',
		{ text: 'Button', url, textColor: ink, backgroundColor: 'transparent' },
	],
	list: (ink) => ['list', { items: ['First', 'Second'], textColor: ink }],
	menu: (ink) => ['menu', { textColor: ink }],
	'social labels': () => [
		'social',
		{ showLabels: true, links: [{ platform: 'github', url, enabled: true }] },
	],
	table: (ink) => [
		'table',
		{
			captionText: 'Caption',
			footerRow: ['Total', '', '3'],
			headerTextColor: ink,
			stripeColor: NAVY,
		},
	],
	'table with see-through header and coloured cells': (ink) => [
		'table',
		{
			headerBackgroundColor: 'transparent',
			headerTextColor: ink,
			cells: [
				[{ content: 'plain' }, { content: 'navy', backgroundColor: NAVY }],
				[{ content: 'striped' }, { content: 'none', backgroundColor: 'transparent' }],
			],
		},
	],
	accordion: (ink) => [
		'accordion',
		{ headerTextColor: ink, sections: [{ id: 's1', title: 'Question', items: [] }] },
	],
	'accordion with a see-through header': (ink) => [
		'accordion',
		{
			headerTextColor: ink,
			headerBackgroundColor: 'transparent',
			sections: [{ id: 's2', title: 'Question', items: [] }],
		},
	],
	'progress label': (ink) => ['progressBar', { labelColor: ink }],
	'progress bar without a label': () => ['progressBar', { labelPosition: 'inside', value: 10 }],
	'progress label inside': () => ['progressBar', { labelPosition: 'inside', barColor: '#4CAF50' }],
	'progress label inside a dark bar': () => [
		'progressBar',
		{ labelPosition: 'inside', barColor: NAVY },
	],
};

const SURFACES: Record<string, Content> = {
	page: {},
	light: { backgroundColor: PALE },
	dark: { backgroundColor: NAVY },
	'dark background': { backgroundColor: PALE, darkBackgroundColor: '#1f1f1f' },
	'light dark background': { darkBackgroundColor: '#fafafa' },
	'dark text': { backgroundColor: PALE, darkTextColor: '#eeeeee' },
	'dark text on the page': { darkTextColor: '#444444' },
	both: { backgroundColor: PALE, darkBackgroundColor: '#fafafa', darkTextColor: '#dddddd' },
};

/** The surface as the block's own: a button's fill is not its section's. */
const onSurface = (type: BlockType, { backgroundColor, ...dark }: Content): Content =>
	type === 'button'
		? { ...dark, blockBackgroundColor: backgroundColor }
		: { ...dark, backgroundColor };

/** Skips bullets, separators and arrows, which the check leaves out. */
const isWords = (text: string): boolean => /[a-z0-9]{2}/i.test(text);

type Mode = 'light' | 'dark';

/** Every pair of colours a reader cannot read, as the check names them. */
const unreadable = async (
	mode: Mode,
	blocks: EditorBlock[],
	theme?: EmailTheme
): Promise<string[]> => {
	const page = await showEmail(blocks, 'appleMail', 700, { theme }, { colorScheme: mode });
	const hex = (color: string) => toCss(parseCssColor(color)!);
	const pairs = textContrasts(page)
		.filter(({ text, ratio }) => isWords(text) && ratio < WCAG_AA_CONTRAST)
		.map(({ color, behind }) => `${hex(color)} / ${hex(behind)}`);
	return [...new Set(pairs)].sort();
};

const CHECKS = { light: lightContrastItems, dark: darkContrastItems };

const found = (mode: Mode, blocks: EditorBlock[], theme?: EmailTheme): unknown[] =>
	CHECKS[mode](blocks, { ...DEFAULT_THEME, ...theme })
		.map(({ label }) => label)
		// Two blocks can share a pair, which `unreadable` names once.
		.filter((label, index, all) => all.indexOf(label) === index)
		.sort();

describe.each<Mode>(['light', 'dark'])('the contrast check agrees with a %s client', (mode) => {
	it.each(Object.entries(BLOCKS))('for a %s', async (_name, content) => {
		for (const [surface, colors] of Object.entries(SURFACES)) {
			// Some blocks have no colour of their own to vary.
			for (const ink of content.length > 0 ? INKS : ['']) {
				const [type, own] = content(ink);
				const at = `${ink} on ${surface}`;
				const root = [block(type, { ...own, ...onSurface(type, colors) })];
				expect(found(mode, root), at).toEqual(await unreadable(mode, root));
			}
		}
	});

	it.each(['text', 'see-through button'])('for a nested %s', async (name) => {
		for (const [surface, colors] of Object.entries(SURFACES)) {
			for (const ink of INKS) {
				const nested = () => {
					const [type, own] = BLOCKS[name]!(ink);
					return block(type, own);
				};
				const trees = {
					container: block('container', { ...colors, items: [nested()] }),
					'nested container': block('container', {
						backgroundColor: PALE,
						items: [block('container', { ...colors, items: [nested()] })],
					}),
					column: block('columns', {
						columnCount: 1,
						columns: [[nested()]],
						columnStyles: [colors],
					}),
					'columns in a container': block('container', {
						backgroundColor: '#808080',
						items: [block('columns', { ...colors, columnCount: 1, columns: [[nested()]] })],
					}),
					accordion: block('accordion', {
						...colors,
						sections: [{ id: 's3', title: '', items: [nested()] }],
					}),
				};
				for (const [tree, root] of Object.entries(trees)) {
					const at = `${ink} on ${surface} in ${tree}`;
					expect(found(mode, [root]), at).toEqual(await unreadable(mode, [root]));
				}
			}
		}
	});

	it('for social labels in a container', async () => {
		for (const [surface, colors] of Object.entries(SURFACES)) {
			// The label colour follows the background the block draws under it.
			for (const own of [{}, { backgroundColor: '#808080' }, { backgroundColor: NAVY }]) {
				const labels = block('social', { ...BLOCKS['social labels']!('')[1], ...own });
				const inner = block('container', { ...colors, items: [labels] });
				for (const root of [
					inner,
					block('container', { items: [inner] }),
					block('container', { backgroundColor: PALE, items: [inner] }),
				]) {
					expect(found(mode, [root]), surface).toEqual(await unreadable(mode, [root]));
				}
			}
		}
	});

	it('for colours that come from the theme', async () => {
		const defaults = (colors: Content) => ({ container: colors, list: colors, table: colors });
		for (const [surface, colors] of Object.entries(SURFACES)) {
			const theme = { blockDefaults: defaults(colors) } as EmailTheme;
			const button = block('button', { text: 'Button', url, backgroundColor: 'transparent' });
			const blocks = [
				block('container', { items: [button] }),
				block('list', { textColor: '#808080' }),
				block('table', {}),
			];
			expect(found(mode, blocks, theme), surface).toEqual(await unreadable(mode, blocks, theme));
		}
	});

	it("for table cells in the theme's text colour", async () => {
		for (const [surface, colors] of Object.entries(SURFACES)) {
			for (const bodyTextColor of INKS) {
				const theme: EmailTheme = { bodyTextColor };
				const blocks = Object.keys(BLOCKS)
					.filter((name) => name.startsWith('table'))
					.map((name) => {
						const [type, own] = BLOCKS[name]!('#333333');
						return block(type, { ...own, ...colors });
					});
				const at = `${bodyTextColor} on ${surface}`;
				expect(found(mode, blocks, theme), at).toEqual(await unreadable(mode, blocks, theme));
			}
		}
	});
});
