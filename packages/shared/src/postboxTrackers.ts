/**
 * Tracking-pixel classification for Postbox received mail (Apple-Mail-Privacy-
 * style transparency), plus the remote-image strip the agent pipeline uses.
 *
 * Pure functions that make no network call and never touch the sanitizer
 * allowlist. The reader's resource inventory (`apps/web/app/utils/
 * postboxRemoteResources.ts`) walks every way a sanitized body can load a
 * remote resource (an `<img>` src, each srcset candidate, a CSS background)
 * and classifies each one here. That inventory powers:
 *   - the "Images blocked — N tracking pixels detected" banner,
 *   - keeping pixels stripped when the user clicks "Show images"
 *     (with a separate "load everything" escalation),
 *   - the shield badge naming the tracker hosts.
 *
 * Heuristics (a remote http(s) resource is flagged when ANY holds for the
 * element it sits on):
 *   - declared 0/1px size via width/height attributes or inline style,
 *   - `display:none` in inline style,
 *   - its host matches a well-known open-tracker pattern
 *     (see `postboxTrackerHosts.ts`).
 *
 * `data:`/`cid:` resources are never flagged — they cannot phone home.
 */

import {
	isEmbeddedResourceUrl,
	normalizeResourceUrl,
	remoteImageRewriter,
	type RewriteTally,
} from './postboxRemoteRefs';
import { rewriteMarkup, type ScanWork } from './postboxTagScan';
import { TRACKER_HOST_PATTERNS } from './postboxTrackerHosts';

export { isEmbeddedResourceUrl } from './postboxRemoteRefs';
export type { ScanWork } from './postboxTagScan';

export interface TrackerDetection {
	/** Number of elements in the sanitized HTML that load a probable tracker. */
	pixelCount: number;
	/** Deduped, sorted hosts of the flagged resources (for the badge popover). */
	trackerHosts: readonly string[];
}

/** Read one property value out of an inline style string. */
function styleProp(style: string, prop: string, work?: ScanWork): string | null {
	// The split reads the whole style, whichever declaration matches.
	if (work) work.chars += style.length;
	for (const decl of style.split(';')) {
		const idx = decl.indexOf(':');
		if (idx === -1) continue;
		if (decl.slice(0, idx).trim().toLowerCase() === prop) {
			return decl.slice(idx + 1).trim();
		}
	}
	return null;
}

/** True when a declared dimension is 0 or 1 (px or unitless). */
function isPixelSize(value: string | null): boolean {
	if (value == null) return false;
	const n = Number.parseFloat(value);
	return Number.isFinite(n) && n <= 1;
}

/** True when a declared dimension is larger than a pixel. */
function isVisibleSize(value: string | null): boolean {
	if (value == null) return false;
	const n = Number.parseFloat(value);
	return Number.isFinite(n) && n > 1;
}

/**
 * Host of a remote http(s) or protocol-relative URL, parsed the way the
 * browser parses it. Null for anything else: an embedded `data:`/`cid:`
 * reference, a relative path, another scheme, or a URL that does not parse.
 */
export function remoteResourceHost(url: string | null): string | null {
	if (url == null) return null;
	const base = 'https://owlat.invalid/';
	try {
		const parsed = new URL(normalizeResourceUrl(url), base);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		if (parsed.href.startsWith(base)) return null;
		// One trailing root dot names the same host (`list-manage.com.`), so it
		// must not slip past the tracker suffix match.
		const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
		return host || null;
	} catch {
		return null;
	}
}

function isKnownTrackerHost(host: string): boolean {
	return TRACKER_HOST_PATTERNS.some((pattern) => host === pattern || host.endsWith(`.${pattern}`));
}

/** The element a remote resource is loaded for: its size and visibility hints. */
export interface RemoteResourceContext {
	width: string | null;
	height: string | null;
	style: string;
}

/** What an element's size and visibility say about every resource on it. */
export interface TrackingHints {
	/** Hidden (`display:none`) or declared 0/1px: whatever it loads is a beacon. */
	looksLikePixel: boolean;
}

/**
 * Read an element's hints once. The reader classifies every reference on an
 * element (thousands of CSS URLs, possibly) against the same hints, so they
 * must not be re-derived from the style per URL; `work` counts each
 * derivation and the style it reads, so a test can tell.
 */
export function elementTrackingHints(
	context: RemoteResourceContext,
	work?: ScanWork
): TrackingHints {
	if (work) {
		work.steps += 1;
		work.chars += context.style.length;
	}
	if (/display\s*:\s*none/i.test(context.style)) return { looksLikePixel: true };
	const dims = [
		context.width,
		styleProp(context.style, 'width', work),
		context.height,
		styleProp(context.style, 'height', work),
	];
	// Pixel-sized: at least one declared 0/1px dimension and none larger.
	return { looksLikePixel: dims.some(isPixelSize) && !dims.some(isVisibleSize) };
}

/**
 * Classify one remote resource reference (an `<img>` src, one srcset
 * candidate, or a CSS background URL) by the element it sits on. Exported for
 * the reader's resource inventory, which covers every way a body loads one.
 */
export function isTrackingResource(url: string, hints: TrackingHints): boolean {
	// No remote fetch -> cannot track, regardless of size/visibility.
	if (isEmbeddedResourceUrl(url)) return false;
	const host = remoteResourceHost(url);
	// A reference that is neither embedded nor a readable http(s) URL is
	// treated as a tracker: its host cannot be checked against the list.
	if (!host) return true;
	return isKnownTrackerHost(host) || hints.looksLikePixel;
}

// Removing a tag can join the text around it into a new one (`<<img …>img …>`)
// or pair a quote differently, so each round re-reads the previous one's
// output. Crafted input that keeps doing so past the last round gets a pass
// that blanks the URLs left and removes no tag, so it can form no new one.
const MAX_STRIP_ROUNDS = 4;

export interface RemoteImageStripResult {
	/** HTML with every remote image reference removed. */
	html: string;
	/** How many elements lost a remote reference (tracking pixels included). */
	strippedRemoteImages: number;
}

/**
 * Remove EVERY remote image reference from an HTML body, whichever element
 * carries it: a 1×1 / display:none / known-tracker pixel is just a remote
 * image, so this covers them all. An `<img>` with nothing inline to show goes
 * whole. Anywhere else (`srcset`, `<source>`, `poster`, `background`, inline
 * styles, SVG, …; the list is in `postboxRemoteRefs.ts`) only the reference
 * goes, and a `<style>` that names one is emptied. Inline `data:`/`cid:` images
 * and non-image content stay as they are.
 *
 * This is the single privacy-strip primitive shared by:
 *   - the OUTBOUND auto-send reference monitor (so an unattended reply can't
 *     beacon), and
 *   - the INBOUND agent pipeline (so merely scanning/reading a message for
 *     context never resolves a remote pixel and leaks an open + IP to the
 *     sender — the AI reads every inbound, which would otherwise register an
 *     "open" on every message automatically).
 *
 * Pure string surgery — makes NO network call and never touches the sanitizer
 * allowlist. Fails soft: any unexpected error returns the input unchanged with
 * a zero count, so callers degrade to their prior behaviour. `work`, when
 * given, accumulates the characters and tags every pass read.
 */
export function stripRemoteImages(html: string, work?: ScanWork): RemoteImageStripResult {
	try {
		let out = html;
		let strippedRemoteImages = 0;
		for (let round = 0; round <= MAX_STRIP_ROUNDS; round++) {
			const tally: RewriteTally = { removed: 0, stripped: 0 };
			if (work) work.steps += 1;
			out = rewriteMarkup(out, remoteImageRewriter(tally, round < MAX_STRIP_ROUNDS, work), work);
			strippedRemoteImages += tally.stripped;
			if (tally.removed === 0) break;
		}
		return { html: out, strippedRemoteImages };
	} catch {
		return { html, strippedRemoteImages: 0 };
	}
}
