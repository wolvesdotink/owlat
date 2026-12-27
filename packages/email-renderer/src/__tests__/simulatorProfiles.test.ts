import { describe, expect, it } from 'vitest';
import caniemail from '@owlat/shared/caniemailData';
import { emailClients } from '@owlat/shared';
import { latestSupport } from '@owlat/shared/caniemailSupport';
import { clientProfiles } from '../simulators/profiles';
import type { TargetClient } from '../types';

/** Properties with a value on which a preview differs, tried on a table cell. */
const DECLARATIONS: Record<string, string> = {
	'align-items': 'center',
	animation: 'spin 1s',
	'aspect-ratio': '1/1',
	'background-blend-mode': 'multiply',
	'background-clip': 'text',
	'background-color': 'red',
	'background-image': 'url(https://example.com/a.png)',
	'background-origin': 'border-box',
	'background-position': 'center',
	'background-repeat': 'no-repeat',
	'background-size': 'cover',
	'border-collapse': 'collapse',
	'border-radius': '4px',
	'border-spacing': '0',
	'box-shadow': '0 0 1px red',
	'box-sizing': 'border-box',
	'caption-side': 'bottom',
	clear: 'both',
	'clip-path': 'circle(50%)',
	color: 'red',
	'column-count': '2',
	cursor: 'pointer',
	filter: 'blur(1px)',
	'flex-direction': 'column',
	'flex-wrap': 'wrap',
	float: 'left',
	'font-family': 'Arial',
	'font-size': '12px',
	'font-stretch': 'condensed',
	'font-weight': 'bold',
	gap: '4px',
	'grid-template': 'none',
	height: '10px',
	hyphens: 'auto',
	inset: '0',
	'justify-content': 'center',
	'letter-spacing': '1px',
	'line-height': '1.5',
	'list-style-position': 'inside',
	'list-style-type': 'square',
	margin: '4px',
	'max-height': '10px',
	'min-height': '10px',
	'min-width': '10px',
	'mix-blend-mode': 'multiply',
	'object-fit': 'cover',
	'object-position': 'center',
	opacity: '0.5',
	outline: 'none',
	overflow: 'hidden',
	'overflow-wrap': 'break-word',
	padding: '4px',
	'shape-outside': 'circle()',
	'tab-size': '2',
	'table-layout': 'fixed',
	'text-align': 'center',
	'text-align-last': 'right',
	'text-decoration': 'underline',
	'text-emphasis': 'dot',
	'text-overflow': 'ellipsis',
	'text-shadow': '0 0 1px red',
	'text-transform': 'uppercase',
	'text-wrap': 'balance',
	transform: 'none',
	transition: 'none',
	'vertical-align': 'top',
	visibility: 'hidden',
	'white-space': 'nowrap',
	width: '10px',
	'word-break': 'break-all',
	'word-spacing': '1px',
	'writing-mode': 'vertical-rl',
	'z-index': '1',
};

const VALUES: Record<string, readonly [string, string]> = {
	'css-linear-gradient': ['background', 'linear-gradient(red,blue)'],
	'css-radial-gradient': ['background', 'radial-gradient(red,blue)'],
	'css-conic-gradient': ['background', 'conic-gradient(red,blue)'],
	'css-variables': ['color', 'var(--x)'],
	'css-unit-calc': ['width', 'calc(100% - 4px)'],
	'css-unit-rem': ['font-size', '2rem'],
	'css-rgba': ['color', 'rgba(0,0,0,0.5)'],
	'css-display-flex': ['display', 'flex'],
	'css-important': ['color', 'red!important'],
	'css-backdrop-filter': ['backdrop-filter', 'blur(1px)'],
	'css-block-inline-size': ['inline-size', '10px'],
	'css-border-inline-block': ['border-inline', '1px solid red'],
	'css-border-radius-logical': ['border-start-start-radius', '4px'],
	'css-column-layout-properties': ['column-width', '100px'],
	'css-function-light-dark': ['color', 'light-dark(red,blue)'],
	'css-intrinsic-size': ['width', 'fit-content'],
	'css-left-right-top-bottom': ['top', '4px'],
	'css-margin-inline-block': ['margin-inline', '4px'],
	'css-mask-image': ['mask-image', 'none'],
	'css-padding-inline-block': ['padding-block', '4px'],
	'css-text-decoration-color': ['text-decoration-color', 'red'],
	'css-text-decoration-line': ['text-decoration-line', 'underline'],
	'css-text-decoration-style': ['text-decoration-style', 'dotted'],
	'css-text-decoration-thickness': ['text-decoration-thickness', '1px'],
	'css-text-underline-offset': ['text-underline-offset', '1px'],
};

/** Nothing a reader sees. Profiles that are not in `STRICT` keep some of these against the data. */
const UNSEEN: Record<string, readonly [string, string]> = {
	'css-orphans': ['orphans', '2'],
	'css-scroll-snap': ['scroll-snap-type', 'x'],
	'css-text-decoration-skip-ink': ['text-decoration-skip-ink', 'none'],
	'css-widows': ['widows', '2'],
};
const STRICT: ReadonlySet<TargetClient> = new Set([
	'gmxWeb',
	'gmxIos',
	'gmxAndroid',
	'orange',
	'laPoste',
]);

/** Where a profile leaves the data on purpose. */
const LONGHANDS_WORK = 'a dropped property takes along its longhands, which work';
const DIFFERENCES: Partial<Record<TargetClient, Record<string, string>>> = {
	gmailOtherAccount: {
		'css-text-decoration-line': LONGHANDS_WORK,
		'css-text-decoration-style': LONGHANDS_WORK,
	},
	yahooMail: {
		'css-height': 'Yahoo rewrites it to min-height, which looks the same',
	},
	samsungMail: {
		'css-border-inline-block': LONGHANDS_WORK,
		'css-margin-inline-block': LONGHANDS_WORK,
		'css-padding-inline-block': LONGHANDS_WORK,
	},
};

type Stats = Record<string, Record<string, Record<string, string>>>;
const features = new Map(
	(
		caniemail.data as Array<{ slug: string; stats: Stats; notes_by_num: Record<string, string> }>
	).map((entry) => [entry.slug, entry])
);

const support = (client: TargetClient, slug: string): string[] =>
	emailClients
		.filter((entry) => entry.simulator === client)
		.flatMap((entry) => entry.canIEmail)
		.flatMap(([family, platform]) => {
			const versions = features.get(slug)!.stats[family]?.[platform];
			const code = versions && latestSupport(versions);
			return code && code !== 'u' ? [code] : [];
		});

describe.each(Object.keys(clientProfiles) as TargetClient[])('%s follows Can I Email', (client) => {
	it('stands for at least one client of the list', () => {
		expect(emailClients.some((entry) => entry.simulator === client)).toBe(true);
	});

	it('cuts off what does not fit where one of its apps cannot scroll to it', () => {
		const overflow = features.get('css-overflow')!;
		expect(overflow.notes_by_num['1']).toContain('Cannot scroll through to hidden content');
		const newest = emailClients
			.filter((entry) => entry.simulator === client)
			.flatMap((entry) => entry.canIEmail)
			.map(([family, platform]) => Object.values(overflow.stats[family]?.[platform] ?? {}).at(-1));
		const clips = newest.some((support) => support?.split(' ').includes('#1'));
		expect(clientProfiles[client].clipsOverflow ?? false).toBe(clips);
	});

	const { keepInline } = clientProfiles[client];
	const cases: Array<readonly [string, string, string]> = [
		...Object.entries(DECLARATIONS).map(
			([property, value]) => [`css-${property}`, property, value] as const
		),
		...Object.entries({ ...VALUES, ...(STRICT.has(client) ? UNSEEN : {}) }).map(
			([slug, [property, value]]) => [slug, property, value] as const
		),
	].filter(([slug]) => features.has(slug));

	it('drops what no version of it supports and keeps what every one does', () => {
		const wrong = cases.filter(([slug, property, value]) => {
			const codes = support(client, slug);
			const kept = keepInline('td', property, value);
			if (codes.length === 0) return false;
			return codes.every((code) => code === 'n') ? kept : codes.every((c) => c === 'y') && !kept;
		});
		expect(wrong.map(([slug]) => slug).sort()).toEqual(
			Object.keys(DIFFERENCES[client] ?? {}).sort()
		);
	});

	// Can I Email tests single rules apart from `<style>` itself, so their results
	// can be older than the one that says a client reads none.
	const ignoresStyles = clientProfiles[client].styles === 'none';

	it('reads style blocks only where Can I Email found some that work', () => {
		if (support(client, 'html-style').every((code) => code === 'n')) {
			expect(ignoresStyles).toBe(true);
		} else if (client !== 'gmailOtherAccount') {
			expect(ignoresStyles).toBe(false);
		}
	});

	it.each([
		['css-at-media', '(max-width:480px)'],
		['css-at-media-prefers-color-scheme', '(prefers-color-scheme:dark)'],
		['css-at-media-device-pixel-ratio', '(-webkit-min-device-pixel-ratio:0)'],
	])('%s', (slug, query) => {
		if (ignoresStyles) return;
		const codes = support(client, slug);
		const profile = clientProfiles[client];
		const followed = profile.rules.media(query) !== '';
		if (codes.every((code) => code === 'n')) expect(followed).toBe(false);
		if (codes.every((code) => code === 'y')) expect(followed).toBe(true);
	});

	it.each([
		['css-pseudo-class-checked', '.a:checked~.b'],
		['css-pseudo-class-not', 'p:not(.a)'],
		['css-selector-class', '.a'],
	])('%s', (slug, selector) => {
		if (ignoresStyles) return;
		const codes = support(client, slug);
		const profile = clientProfiles[client];
		const followed = profile.rules.keepSelector(selector);
		if (codes.every((code) => code === 'n')) expect(followed).toBe(false);
		if (codes.every((code) => code === 'y')) expect(followed).toBe(true);
	});
});
