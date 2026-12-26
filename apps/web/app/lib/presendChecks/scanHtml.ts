/**
 * Read what the pre-send checks need out of the rendered HTML: its size, its
 * links, its images and its visible text. The HTML is parsed into an inert
 * document (`DOMParser` loads no images and runs no scripts).
 */

export interface ScannedLink {
	/** The `href` exactly as written, merge tags included. */
	href: string;
	/** The visible text, collapsed; '' for an image-only link. */
	text: string;
}

export interface ScannedImage {
	src: string;
	/** `null` when the attribute is missing altogether. */
	alt: string | null;
	/** A `width` attribute or a CSS `width` on the element. */
	hasWidth: boolean;
}

export interface ScannedHtml {
	/** UTF-8 bytes of the HTML as stored. */
	bytes: number;
	links: ScannedLink[];
	/** Addresses of links drawn a second time for Outlook on Windows, as written. */
	outlookLinks: string[];
	images: ScannedImage[];
	/** Addresses of background pictures, from inline styles and `background` attributes. */
	backgrounds: string[];
	/** Addresses listed in `srcset` attributes. */
	srcsets: string[];
	/** The text a reader sees, whitespace collapsed. */
	text: string;
	/** Rendered without dark styles (the light-only setting of the email or the brand kit). */
	isLightOnly: boolean;
}

/** `background: … url(…)` and `background-image: url(…)`, quoted or not. */
const BACKGROUND_URL = /background(?:-image)?\s*:[^;]*?url\(\s*(['"]?)(.*?)\1\s*\)/gi;

/** A size on its own (`2x`, `600w`), or in front of the next address when no space follows the comma. */
const SRCSET_SIZE = /^[\d.]+[wxh](?:,|$)/;

/** The addresses of a `srcset`: `a.png, b.png 2x` gives `a.png` and `b.png`. */
function srcsetAddresses(srcset: string): string[] {
	return srcset
		.split(/\s+/)
		.map((part) => part.replace(SRCSET_SIZE, '').replace(/^,|,$/g, ''))
		.filter(Boolean);
}

/** A linked VML shape. It sits in a conditional comment, so no element stands for it. */
const OUTLOOK_LINK = /<v:\w+\s[^>]*?\bhref="([^"]*)"/g;

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();

export function scanHtml(html: string): ScannedHtml {
	const bytes = new TextEncoder().encode(html).length;
	const doc = new DOMParser().parseFromString(html, 'text/html');
	// Hidden machinery is not content: the preheader and MSO conditionals.
	for (const node of doc.querySelectorAll('style, script, title')) node.remove();

	const links = [...doc.querySelectorAll('a')].map((anchor) => ({
		href: anchor.getAttribute('href') ?? '',
		text: collapse(anchor.textContent ?? ''),
	}));

	const images = [...doc.querySelectorAll('img')].map((img) => {
		const style = img.getAttribute('style') ?? '';
		return {
			src: img.getAttribute('src') ?? '',
			alt: img.getAttribute('alt'),
			hasWidth: img.hasAttribute('width') || /(^|;)\s*width\s*:/i.test(style),
		};
	});

	const backgrounds = [...doc.querySelectorAll('[background], [style*="url(" i]')].flatMap(
		(element) => [
			element.getAttribute('background') ?? '',
			...[...(element.getAttribute('style') ?? '').matchAll(BACKGROUND_URL)].map(
				(match) => match[2]!
			),
		]
	);

	const srcsets = [...doc.querySelectorAll('[srcset]')].flatMap((element) =>
		srcsetAddresses(element.getAttribute('srcset') ?? '')
	);

	return {
		bytes,
		links,
		outlookLinks: [...html.matchAll(OUTLOOK_LINK)].map((match) => match[1]!),
		images,
		backgrounds: backgrounds.filter(Boolean),
		srcsets,
		text: collapse(doc.body?.textContent ?? ''),
		isLightOnly: doc.querySelector('meta[name="color-scheme"][content="light only"]') !== null,
	};
}

/** Merge-tag syntax the send path fills (`delivery/sendComposition/personalization.ts`). */
const MERGE_TAG = /\{\{(\w+)(?:\|'([^']*)')?\}\}/g;

export function hasMergeTag(value: string): boolean {
	return value.includes('{{') || value.includes('}}');
}

/** True when every `{{` … `}}` in `value` is a tag the send path can fill. */
export function mergeTagsWellFormed(value: string): boolean {
	const stripped = value.replace(MERGE_TAG, '');
	return !stripped.includes('{{') && !stripped.includes('}}');
}

/** `value` with its merge tags removed, which is how a URL is probed. */
export function withoutMergeTags(value: string): string {
	return value.replace(MERGE_TAG, '');
}
