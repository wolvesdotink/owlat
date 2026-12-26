import { describe, expect, it } from 'vitest';
import caniemail from '../generated/caniemail-data.json';
import { latestSupport } from '../caniemailSupport';
import { emailImageTypeFromUrl, unsafeEmailImageFormat } from '../emailImageFormats';

type Stats = Record<string, Record<string, Record<string, string>>>;
const features = caniemail.data as unknown as Array<{ slug: string; stats: Stats }>;

const statsOf = (slug: string): Stats => {
	const feature = features.find((entry) => entry.slug === slug);
	if (!feature) throw new Error(`Can I Email has no ${slug}`);
	return feature.stats;
};

const FAMILY_NAMES: Record<string, string> = {
	gmx: 'GMX',
	'web-de': 'WEB.DE',
	orange: 'Orange',
	sfr: 'SFR',
	'mail-ru': 'Mail.ru',
	fastmail: 'Fastmail',
	'ionos-1and1': 'IONOS',
};

/** The mail apps that do not show a format on at least one of their platforms. */
function appsWithout(slug: string): string[] {
	return Object.entries(statsOf(slug)).flatMap(([family, platforms]) => {
		if (family === 'outlook') {
			// Outlook on Windows is versioned, and old versions stay installed.
			const windows = platforms['windows']!;
			if (latestSupport(windows) === 'n') return ['Outlook (Windows)'];
			return windows['2016'] === 'n' ? ['Outlook 2016 (Windows)'] : [];
		}
		return Object.values(platforms).some((versions) => latestSupport(versions) === 'n')
			? [FAMILY_NAMES[family] ?? family]
			: [];
	});
}

describe('unsafeEmailImageFormat', () => {
	it.each([
		['image/svg+xml', 'image-svg'],
		['image/webp', 'image-webp'],
		['image/avif', 'image-avif'],
		['image/bmp', 'image-bmp'],
		['image/x-icon', 'image-ico'],
	])('names the mail apps Can I Email lists without %s', (mimeType, slug) => {
		const missing = appsWithout(slug);
		expect(missing.length).toBeGreaterThan(0);
		expect([...unsafeEmailImageFormat(mimeType)!.missingIn].sort()).toEqual(missing.sort());
	});

	it('names no single app for HEIC, which most of them do not show', () => {
		expect(appsWithout('image-heif').length).toBeGreaterThan(8);
		expect(unsafeEmailImageFormat('image/heic')).toEqual({ name: 'HEIC', missingIn: [] });
	});

	it('accepts the formats every mail app shows', () => {
		for (const type of ['image/png', 'image/jpeg', 'image/gif', 'IMAGE/PNG; charset=binary']) {
			expect(unsafeEmailImageFormat(type)).toBeNull();
		}
	});

	it('says nothing about a type that is no picture, and flags an unlisted picture type', () => {
		expect(unsafeEmailImageFormat('text/html')).toBeNull();
		expect(unsafeEmailImageFormat('')).toBeNull();
		expect(unsafeEmailImageFormat('image/jxl')).toEqual({ name: 'JXL', missingIn: [] });
	});

	it('reads a type with parameters and any case', () => {
		expect(unsafeEmailImageFormat('Image/SVG+XML; charset=utf-8')?.name).toBe('SVG');
	});
});

describe('other names for PNG and JPEG', () => {
	it.each(['image/pjpeg', 'image/x-png', 'image/apng'])('does not flag %s', (type) => {
		expect(unsafeEmailImageFormat(type)).toBeNull();
	});
});

describe('emailImageTypeFromUrl', () => {
	it('reads the type from the file extension of the path', () => {
		expect(emailImageTypeFromUrl('https://cdn.example/a/logo.SVG?v=2#x')).toBe('image/svg+xml');
		expect(emailImageTypeFromUrl('https://cdn.example/hero.webp')).toBe('image/webp');
	});

	it('names the formats every mail app shows too', () => {
		expect(emailImageTypeFromUrl('https://cdn.example/a.png')).toBe('image/png');
		expect(emailImageTypeFromUrl('https://cdn.example/a.JPG')).toBe('image/jpeg');
		expect(emailImageTypeFromUrl('https://cdn.example/a.jpeg')).toBe('image/jpeg');
		expect(emailImageTypeFromUrl('https://cdn.example/a.gif')).toBe('image/gif');
	});

	it('answers null without a known extension', () => {
		expect(emailImageTypeFromUrl('https://cdn.example/api/storage/abc')).toBeNull();
		expect(emailImageTypeFromUrl('https://cdn.example/x?file=logo.svg')).toBeNull();
		expect(emailImageTypeFromUrl('not a url')).toBeNull();
	});

	it.each([
		['avif', 'AVIF'],
		['bmp', 'BMP'],
		['ico', 'ICO'],
		['heic', 'HEIC'],
		['heif', 'HEIC'],
		['tif', 'TIFF'],
		['tiff', 'TIFF'],
	])('names the format of a .%s address', (extension, name) => {
		const type = emailImageTypeFromUrl(`https://cdn.example/a.${extension}`);
		expect(unsafeEmailImageFormat(type!)?.name).toBe(name);
	});
});
