import { describe, expect, it } from 'vitest';
import caniemail from '@owlat/shared/caniemailData';
import { latestSupport } from '@owlat/shared/caniemailSupport';
import { clientProfiles } from '../simulators/profiles';
import type { TargetClient } from '../types';

/** The Can I Email columns each profile stands for. */
const COLUMNS: Record<TargetClient, ReadonlyArray<readonly [string, string]>> = {
	appleMail: [
		['apple-mail', 'macos'],
		['apple-mail', 'ios'],
	],
	gmail: [
		['gmail', 'desktop-webmail'],
		['gmail', 'ios'],
		['gmail', 'android'],
	],
	gmailOtherAccount: [
		['gmail', 'ios'],
		['gmail', 'android'],
	],
	outlookDesktop: [['outlook', 'windows']],
	outlookNew: [
		['outlook', 'outlook-com'],
		['outlook', 'macos'],
		['outlook', 'ios'],
		['outlook', 'android'],
	],
	yahooMail: [
		['yahoo', 'desktop-webmail'],
		['yahoo', 'ios'],
		['yahoo', 'android'],
	],
	samsungMail: [['samsung-email', 'android']],
	thunderbird: [
		['thunderbird', 'macos'],
		['thunderbird', 'windows'],
	],
	protonMail: [
		['protonmail', 'desktop-webmail'],
		['protonmail', 'ios'],
		['protonmail', 'android'],
	],
	hey: [['hey', 'desktop-webmail']],
	fastmail: [['fastmail', 'desktop-webmail']],
};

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
	'font-weight': 'bold',
	gap: '4px',
	'grid-template': 'none',
	height: '10px',
	'justify-content': 'center',
	'letter-spacing': '1px',
	'line-height': '1.5',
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
	padding: '4px',
	'table-layout': 'fixed',
	'text-align': 'center',
	'text-decoration': 'underline',
	'text-emphasis': 'dot',
	'text-overflow': 'ellipsis',
	'text-shadow': '0 0 1px red',
	'text-transform': 'uppercase',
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
};

/** Where a profile leaves the data on purpose. */
const DIFFERENCES: Partial<Record<TargetClient, Record<string, string>>> = {
	yahooMail: {
		'css-height': 'Yahoo rewrites it to min-height, which looks the same',
	},
};

type Stats = Record<string, Record<string, Record<string, string>>>;
const features = new Map(
	(caniemail.data as Array<{ slug: string; stats: Stats }>).map((entry) => [entry.slug, entry])
);

const support = (client: TargetClient, slug: string): string[] =>
	COLUMNS[client].flatMap(([family, platform]) => {
		const versions = features.get(slug)!.stats[family]?.[platform];
		const code = versions && latestSupport(versions);
		return code && code !== 'u' ? [code] : [];
	});

describe.each(Object.keys(COLUMNS) as TargetClient[])('%s follows Can I Email', (client) => {
	const { keepInline } = clientProfiles[client];
	const cases: Array<readonly [string, string, string]> = [
		...Object.entries(DECLARATIONS).map(
			([property, value]) => [`css-${property}`, property, value] as const
		),
		...Object.entries(VALUES).map(([slug, [property, value]]) => [slug, property, value] as const),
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

	it.each([
		['css-at-media', '(max-width:480px)'],
		['css-at-media-prefers-color-scheme', '(prefers-color-scheme:dark)'],
		['css-at-media-device-pixel-ratio', '(-webkit-min-device-pixel-ratio:0)'],
	])('%s', (slug, query) => {
		const codes = support(client, slug);
		const profile = clientProfiles[client];
		const followed = profile.styles !== 'none' && profile.rules.media(query) !== '';
		if (codes.every((code) => code === 'n')) expect(followed).toBe(false);
		if (codes.every((code) => code === 'y')) expect(followed).toBe(true);
	});

	it.each([
		['css-pseudo-class-checked', '.a:checked~.b'],
		['css-pseudo-class-not', 'p:not(.a)'],
		['css-selector-class', '.a'],
	])('%s', (slug, selector) => {
		const codes = support(client, slug);
		const profile = clientProfiles[client];
		const followed = profile.styles !== 'none' && profile.rules.keepSelector(selector);
		if (codes.every((code) => code === 'n')) expect(followed).toBe(false);
		if (codes.every((code) => code === 'y')) expect(followed).toBe(true);
	});
});
