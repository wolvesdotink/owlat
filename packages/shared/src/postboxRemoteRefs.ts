/**
 * Which attributes and style sheets make a mail client fetch something, and
 * what replaces the remote ones. The markup walk is `postboxTagScan.ts`, the
 * CSS and `srcset` parsers are `postboxResourceParsers.ts`; this holds the
 * rules between them for `stripRemoteImages`.
 *
 * Except for a remote `<img>`, which goes whole, only the URL is replaced and
 * the tag stays: dropping a whole `style` could take a `display:none` with it
 * and show text the sender hid, and replacing a value inside its own quotes
 * cannot change where any tag starts or ends.
 */

import { cssFunctionUnits, srcsetCandidates } from './postboxResourceParsers';
import {
	scanStartTag,
	type MarkupRewriter,
	type ScanWork,
	type TagAttribute,
} from './postboxTagScan';

// The named references for ASCII characters: the ones a URL scheme, an
// authority or CSS syntax can be spelled with. Case matters, as in the browser.
// A Map, so a reference named after an Object.prototype member
// (`&constructor;`) is left as it is.
const NAMED_CHAR_REFS: ReadonlyMap<string, string> = new Map([
	['AMP', '&'],
	['GT', '>'],
	['Hat', '^'],
	['LT', '<'],
	['NewLine', '\n'],
	['QUOT', '"'],
	['Tab', '\t'],
	['amp', '&'],
	['apos', "'"],
	['ast', '*'],
	['bsol', '\\'],
	['colon', ':'],
	['comma', ','],
	['commat', '@'],
	['dollar', '$'],
	['equals', '='],
	['excl', '!'],
	['grave', '`'],
	['gt', '>'],
	['lbrace', '{'],
	['lbrack', '['],
	['lcub', '{'],
	['lowbar', '_'],
	['lpar', '('],
	['lsqb', '['],
	['lt', '<'],
	['midast', '*'],
	['num', '#'],
	['percnt', '%'],
	['period', '.'],
	['plus', '+'],
	['quest', '?'],
	['quot', '"'],
	['rbrace', '}'],
	['rbrack', ']'],
	['rcub', '}'],
	['rpar', ')'],
	['rsqb', ']'],
	['semi', ';'],
	['sol', '/'],
	['verbar', '|'],
	['vert', '|'],
]);

/** The references a browser also reads without their `;`. */
const SEMICOLON_OPTIONAL = new Set(['AMP', 'GT', 'LT', 'QUOT', 'amp', 'gt', 'lt', 'quot']);

// A letter in the lookahead keeps `[a-z]+` from giving one back: `&quott=` is
// text, not a quote followed by `t=`.
const CHAR_REF_RE = /&(?:#(\d+);?|#x([\da-f]+);?|([a-z]+)(;|(?![=\da-z])))/gi;

function charRefText(ref: string, dec?: string, hex?: string, name?: string, end?: string): string {
	if (name !== undefined) {
		if (!end && !SEMICOLON_OPTIONAL.has(name)) return ref;
		return NAMED_CHAR_REFS.get(name) ?? ref;
	}
	const code = Number.parseInt(dec ?? hex ?? '', dec ? 10 : 16);
	return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
}

/** A raw attribute value decoded, and the way back to offsets in the raw text. */
interface DecodedValue {
	text: string;
	/** Raw offset of a decoded one. Call with ascending offsets only. */
	rawOffset: (at: number) => number;
}

/** Decode a raw attribute value's character references, as the tokenizer does. */
function decodeValue(raw: string, work?: ScanWork): DecodedValue {
	if (work) work.chars += raw.length;
	if (!raw.includes('&')) return { text: raw, rawOffset: (at) => at };
	// After each decoded reference, how far raw offsets are ahead of decoded ones.
	const shifts: Array<{ from: number; by: number }> = [];
	let by = 0;
	const text = raw.replace(CHAR_REF_RE, (ref, dec, hex, name, end, at: number) => {
		const decoded = charRefText(ref, dec, hex, name, end);
		if (decoded.length !== ref.length) {
			const from = at - by + decoded.length;
			by += ref.length - decoded.length;
			shifts.push({ from, by });
		}
		return decoded;
	});
	let next = 0;
	return {
		text,
		rawOffset: (at) => {
			while (next < shifts.length && shifts[next]!.from <= at) next++;
			return at + (next === 0 ? 0 : shifts[next - 1]!.by);
		},
	};
}

/**
 * A URL as the browser's URL parser sees it: leading and trailing C0 controls
 * and spaces stripped, and every tab and newline removed wherever it sits, so
 * `https:<TAB>//tracker.example/` is read as the fetch it becomes.
 */
export function normalizeResourceUrl(url: string): string {
	// Index scans rather than an anchored regex, which is quadratic on a long
	// run of spaces that does not reach the end.
	let start = 0;
	let end = url.length;
	while (start < end && url.charCodeAt(start) <= 0x20) start++;
	while (end > start && url.charCodeAt(end - 1) <= 0x20) end--;
	return url.slice(start, end).replace(/[\t\n\r]/g, '');
}

/** True for `data:`/`cid:` references: they arrived with the message. */
export function isEmbeddedResourceUrl(url: string): boolean {
	return /^(data|cid):/i.test(normalizeResourceUrl(url));
}

/** True for a URL that is set and is not an inline `data:`/`cid:` part. */
function isRemoteUrl(url: string): boolean {
	// Only inline parts are known not to phone home; anything else, however it
	// is spelled (`https:&#9;//…`, `//host/…`), is stripped.
	return normalizeResourceUrl(url) !== '' && !isEmbeddedResourceUrl(url);
}

/**
 * True for a URL that names its own scheme or host. For CSS and `href`, where a
 * string is often no URL at all (`"Arial"`) or points into the same document
 * (`#gradient`).
 */
function namesRemoteResource(url: string): boolean {
	return (
		/^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(normalizeResourceUrl(url)) &&
		!isEmbeddedResourceUrl(url)
	);
}

// Replaces a remote URL. It works unquoted too: an empty unquoted value would
// make the browser read the next attribute as the value.
const BLANK_URL = 'data:,';
// Replaces a `srcset` candidate. A lone comma is no candidate, so an `<img>`
// falls back to its inline `src`.
const BLANK_CANDIDATE = ',';

/** Elements that open their target as a document or style sheet of its own. */
const DOCUMENT_ELEMENTS = new Set(['embed', 'frame', 'iframe', 'link', 'object']);
/** Elements that load their `href`; anywhere else it is a link to follow. */
const HREF_ELEMENTS = new Set(['base', 'feimage', 'fill', 'image', 'imagedata', 'link', 'use']);
/** Attributes a browser parses as CSS: `style`, SVG's, and what animates them. */
const CSS_ATTRIBUTES = new Set([
	'by',
	'clip-path',
	'cursor',
	'fill',
	'filter',
	'from',
	'marker',
	'marker-end',
	'marker-mid',
	'marker-start',
	'mask',
	'stroke',
	'style',
	'to',
	'values',
]);

/** `xlink:href` → `href`, `v:imagedata` → `imagedata`. */
function localName(name: string): string {
	return name.slice(name.lastIndexOf(':') + 1);
}

/** Every CSS function or string that names a remote resource becomes `none`. */
function blankCss(raw: string, work?: ScanWork): string {
	const css = decodeValue(raw, work);
	let out = '';
	let last = 0;
	for (const unit of cssFunctionUnits(css.text, work, true)) {
		if (!unit.urls.some(namesRemoteResource)) continue;
		out += `${raw.slice(last, css.rawOffset(unit.start))}none`;
		last = css.rawOffset(unit.end);
	}
	return out + raw.slice(last);
}

function blankSrcset(raw: string, work?: ScanWork): string {
	const srcset = decodeValue(raw, work);
	let out = '';
	let last = 0;
	for (const candidate of srcsetCandidates(srcset.text, work)) {
		if (!isRemoteUrl(candidate.url)) continue;
		out += raw.slice(last, srcset.rawOffset(candidate.start)) + BLANK_CANDIDATE;
		last = srcset.rawOffset(candidate.end);
	}
	return out + raw.slice(last);
}

/** An attribute's raw value with every remote image reference replaced. */
function blankAttribute(element: string, attr: string, raw: string, work?: ScanWork): string {
	if (raw === '') return raw;
	const name = localName(attr);
	if (CSS_ATTRIBUTES.has(name)) return blankCss(raw, work);
	const decode = () => decodeValue(raw, work).text;
	switch (name) {
		case 'srcset':
		case 'imagesrcset':
			return blankSrcset(raw, work);
		case 'href':
		case 'data':
		case 'src': {
			if (name === 'href' && !HREF_ELEMENTS.has(element)) return raw;
			if (name === 'data' && element !== 'object') return raw;
			if (raw === BLANK_URL) return raw;
			const url = decode();
			// A `data:` document can hold remote images of its own.
			const embeds = DOCUMENT_ELEMENTS.has(element) && /^data:/i.test(normalizeResourceUrl(url));
			const remote = name === 'href' ? namesRemoteResource(url) : isRemoteUrl(url);
			return embeds || remote ? BLANK_URL : raw;
		}
		case 'background':
		case 'dynsrc':
		case 'lowsrc':
		case 'poster':
			return isRemoteUrl(decode()) ? BLANK_URL : raw;
		case 'srcdoc':
			// A whole document in an attribute: mail has no use for one.
			return BLANK_URL;
		case 'attributename':
			// `<animate attributeName="href">` would set the URL again.
			return localName(decode().trim().toLowerCase()) === 'href' ? BLANK_URL : raw;
		default:
			return raw;
	}
}

/** A style sheet, or nothing when it names a remote resource or an import. */
function keepLocalStyleSheet(css: string, work?: ScanWork): string {
	// SVG decodes character references in a `<style>`, HTML does not.
	const readings = css.includes('&') ? [css, decodeValue(css, work).text] : [css];
	for (const reading of readings) {
		if (work) work.chars += reading.length;
		// `@import`, also with its name escaped.
		if (/@(?:import|[a-z]{0,5}\\)/i.test(reading)) return '';
		for (const unit of cssFunctionUnits(reading, work, true)) {
			if (unit.urls.some(namesRemoteResource)) return '';
		}
	}
	return css;
}

const TAG_START_RE = /<(?=[a-z])/gi;
const STYLE_START_RE = /^<style[\t\n\f\r />]/i;
const IMG_START_RE = /<img(?!\w)/i;
const LOOSE_HREF_RE = /<(?:\w+:)?(base|feimage|fill|image|imagedata|link|use)\b/i;
// An attribute anywhere in a text, quoted or bare, also after a stray quote.
const LOOSE_ATTRIBUTE_RE =
	/\b(attributename|background|clip-path|cursor|data|dynsrc|fill|filter|href|imagesrcset|lowsrc|mask|poster|srcdoc|srcset|src|stroke|style)(\s*=\s*)("[^"]*"|'[^']*'|["']?[^\s>"']+)/gi;

/** What one pass of `remoteImageRewriter` did. */
export interface RewriteTally {
	/** `<img>` tags taken out. */
	removed: number;
	/** Elements and style sheets that lost at least one reference. */
	stripped: number;
}

/**
 * The rewriter that takes every remote image reference out of the markup it is
 * given, counting into `tally`. With `removeImages` false a remote `<img>` is
 * kept with a blank URL, so nothing the pass does can form a new tag.
 */
export function remoteImageRewriter(
	tally: RewriteTally,
	removeImages: boolean,
	work?: ScanWork
): MarkupRewriter {
	const decodedValue = (attrs: readonly TagAttribute[], name: string): string => {
		// The first of duplicates wins, as in the browser.
		const attr = attrs.find((candidate) => candidate.name === name);
		return attr ? decodeValue(attr.value, work).text : '';
	};

	const blankTag = (element: string, text: string, attrs: readonly TagAttribute[]): string => {
		let out = '';
		let last = 0;
		for (const attr of attrs) {
			const value = blankAttribute(element, attr.name, attr.value, work);
			if (value === attr.value) continue;
			out += text.slice(last, attr.start) + value;
			last = attr.end;
		}
		return last === 0 ? text : out + text.slice(last);
	};

	/** An `<img>` whose picture is remote, with no inline source to show instead. */
	const isRemoteImg = (attrs: readonly TagAttribute[]): boolean => {
		const src = decodedValue(attrs, 'src');
		if (isRemoteUrl(src)) return true;
		if (isEmbeddedResourceUrl(src)) return false;
		const candidates = srcsetCandidates(decodedValue(attrs, 'srcset'), work);
		return candidates.length > 0 && candidates.every(({ url }) => isRemoteUrl(url));
	};

	const tag = (name: string, text: string, attrs: readonly TagAttribute[]): string => {
		if (attrs.length === 0) return text;
		if (removeImages && name === 'img' && isRemoteImg(attrs)) {
			tally.removed += 1;
			tally.stripped += 1;
			return '';
		}
		const out = blankTag(localName(name), text, attrs);
		if (out !== text) tally.stripped += 1;
		return out;
	};

	/** Blank whatever looks like an attribute, whichever quote it sits in. */
	const blankLoosely = (text: string): string => {
		if (work) work.chars += 2 * text.length;
		const loader = LOOSE_HREF_RE.exec(text)?.[1]?.toLowerCase() ?? '';
		return text.replace(LOOSE_ATTRIBUTE_RE, (whole, name: string, eq: string, value: string) => {
			const quote = /^["']/.exec(value)?.[0] ?? '';
			const closed = quote !== '' && value.length > 1 && value.endsWith(quote);
			const raw = value.slice(quote.length, closed ? -1 : undefined);
			const element = name.toLowerCase() === 'data' ? 'object' : loader;
			const blank = blankAttribute(element, name.toLowerCase(), raw, work);
			return blank === raw ? whole : `${name}${eq}${quote}${blank}${closed ? quote : ''}`;
		});
	};

	/** A would-be tag in skipped text. */
	const looseTag = (text: string): string => {
		if (work) work.chars += text.length;
		if (!text.includes('=')) return text;
		if (work) work.chars += text.length;
		const img = removeImages ? text.search(IMG_START_RE) : -1;
		if (img !== -1) {
			const imgText = text.slice(img);
			const attrs: TagAttribute[] = [];
			scanStartTag(imgText, 1, (attr) => attrs.push(attr), work);
			if (isRemoteImg(attrs) || hasLooseRemoteSrc(imgText)) {
				tally.removed += 1;
				tally.stripped += 1;
				return blankLoosely(text.slice(0, img));
			}
		}
		const attrs: TagAttribute[] = [];
		scanStartTag(text, 1, (attr) => attrs.push(attr), work);
		const name = localName(/^<([^\s/>]*)/.exec(text)?.[1]?.toLowerCase() ?? '');
		const out = blankLoosely(blankTag(name, text, attrs));
		if (out !== text) tally.stripped += 1;
		return out;
	};

	const hasLooseRemoteSrc = (text: string): boolean => {
		if (work) work.chars += text.length;
		const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(text);
		const raw = src?.[1] ?? src?.[2] ?? src?.[3];
		return raw !== undefined && isRemoteUrl(decodeValue(raw, work).text);
	};

	const styleSheet = (css: string): string => {
		const kept = keepLocalStyleSheet(css, work);
		if (kept !== css) tally.stripped += 1;
		return kept;
	};

	return {
		tag,
		styleSheet,
		skipped: (text) => {
			const starts = new RegExp(TAG_START_RE.source, 'gi');
			if (work) work.chars += text.length;
			let out = '';
			let last = 0;
			// Up to where style sheets were read, so a flood of `<style>` is not
			// read again from each one.
			let sheetsEnd = 0;
			let quotesClose = true;
			for (let start = starts.exec(text); start; start = starts.exec(text)) {
				// The tag's own end, or its first `>` once a quote stays open. A
				// failed scan reads to the end, so there is only one.
				let close = quotesClose ? scanStartTag(text, start.index + 1, undefined, work) : -1;
				if (close === -1) {
					quotesClose = false;
					close = text.indexOf('>', start.index);
				}
				// No `>` left: no later tag can close either.
				if (close === -1) break;
				if (work) {
					work.steps += 1;
					work.chars += close + 1 - start.index;
				}
				out += text.slice(last, start.index) + looseTag(text.slice(start.index, close + 1));
				last = close + 1;
				starts.lastIndex = last;
				if (last < sheetsEnd || !STYLE_START_RE.test(text.slice(start.index, start.index + 7))) {
					continue;
				}
				const sheet = /<\/style/i.exec(text.slice(last));
				sheetsEnd = sheet ? last + sheet.index : text.length;
				if (work) work.chars += sheetsEnd - last;
				if (styleSheet(text.slice(last, sheetsEnd)) === '') {
					last = sheetsEnd;
					starts.lastIndex = last;
				}
			}
			return out + text.slice(last);
		},
	};
}
