/**
 * Turn a picture some mail apps do not show (SVG, WebP, BMP, …) into a PNG or
 * JPEG for emails, in the browser. The server cannot: Convex actions have no
 * image library and little memory.
 *
 * Every picture is drawn through a detached `<img>` onto a canvas. An SVG is
 * active content, and an `<img>` runs none of its scripts and loads nothing it
 * refers to, so nothing from the file may enter the page's own DOM.
 */

/** Twice the widest email body (800 px), so the copy is sharp on a high-density screen. */
export const MAX_EMAIL_IMAGE_WIDTH = 1600;
/** With the width, stays under the canvas area the smallest browsers allow (16.7 MP). */
const MAX_EMAIL_IMAGE_HEIGHT = 8000;
const JPEG_QUALITY = 0.85;
/** The size a browser gives an SVG that states none. */
const SVG_FALLBACK = { width: 300, height: 150 } as const;

export type EmailImageResult =
	| { ok: true; file: File; mimeType: 'image/png' | 'image/jpeg'; width: number; height: number }
	/** `animated`: a still copy would lose the animation. `unreadable`: this browser cannot draw it. */
	| { ok: false; reason: 'animated' | 'unreadable' };

interface Size {
	width: number;
	height: number;
}

export async function toEmailImage(source: Blob, filename: string): Promise<EmailImageResult> {
	try {
		if (isAnimated(new Uint8Array(await source.slice(0, 64).arrayBuffer()))) {
			return { ok: false, reason: 'animated' };
		}
		const isSvg = /^image\/svg\+xml/i.test(source.type);
		const svg = isSvg ? sizeSvg(await source.text()) : null;
		if (isSvg && !svg) return { ok: false, reason: 'unreadable' };
		if (svg === 'animated') return { ok: false, reason: 'animated' };
		const image = await loadImage(svg?.blob ?? source);
		// A vector picture has no size of its own to exceed, so it fills the box.
		const size = svg?.size ?? fit({ width: image.naturalWidth, height: image.naturalHeight }, 1);
		return await encode(image, size, isSvg, filename);
	} catch {
		// A broken file, a format this browser does not know, a canvas it refuses.
		return { ok: false, reason: 'unreadable' };
	}
}

/** `size` inside the largest picture an email needs, scaled by at most `maxScale`. */
function fit(size: Size, maxScale: number): Size {
	const scale = Math.min(
		maxScale,
		MAX_EMAIL_IMAGE_WIDTH / size.width,
		MAX_EMAIL_IMAGE_HEIGHT / size.height
	);
	return {
		width: Math.max(1, Math.round(size.width * scale)),
		height: Math.max(1, Math.round(size.height * scale)),
	};
}

const ascii = (bytes: Uint8Array, from: number, to: number) =>
	String.fromCharCode(...bytes.subarray(from, to));

/** An animated WebP says so in its extended header, an AVIF sequence in its brands. */
function isAnimated(head: Uint8Array): boolean {
	if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 16) === 'WEBPVP8X') {
		return ((head[20] ?? 0) & 0x02) !== 0;
	}
	return ascii(head, 4, 8) === 'ftyp' && ascii(head, 8, 64).includes('avis');
}

const CSS_UNITS: Record<string, number> = {
	'': 1,
	px: 1,
	pt: 4 / 3,
	pc: 16,
	in: 96,
	cm: 96 / 2.54,
	mm: 9.6 / 2.54,
};

const SVG_ANIMATIONS = 'animate, animateTransform, animateMotion, set';

/** An SVG length in px, or `null` for one that depends on the page (`100%`, `2em`). */
function svgLength(value: string | null): number | null {
	const match = /^\s*(\d*\.?\d+(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(value ?? '');
	const unit = match && CSS_UNITS[match[2]!.toLowerCase()];
	const px = unit ? Number(match[1]) * unit : 0;
	return px > 0 && Number.isFinite(px) ? px : null;
}

/**
 * The SVG with the size it will be drawn at written into it, so the browser
 * rasterizes the shapes at that size and does not enlarge a small bitmap. The
 * parsed document is inert: it is only read, changed and serialized.
 */
function sizeSvg(text: string): { blob: Blob; size: Size } | 'animated' | null {
	const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
	if (root.localName !== 'svg') return null;
	if (root.querySelector(SVG_ANIMATIONS) || /@(?:-webkit-)?keyframes\b/i.test(text)) {
		return 'animated';
	}

	const box = (root.getAttribute('viewBox') ?? '')
		.trim()
		.split(/[\s,]+/)
		.map(Number);
	const viewBox =
		box.length === 4 && box.every(Number.isFinite) && box[2]! > 0 && box[3]! > 0
			? { width: box[2]!, height: box[3]! }
			: null;
	let width = svgLength(root.getAttribute('width'));
	let height = svgLength(root.getAttribute('height'));
	if (viewBox) {
		width ??= height ? (height * viewBox.width) / viewBox.height : viewBox.width;
		height ??= (width * viewBox.height) / viewBox.width;
	} else {
		width ??= SVG_FALLBACK.width;
		height ??= SVG_FALLBACK.height;
		root.setAttribute('viewBox', `0 0 ${width} ${height}`);
	}

	const size = fit({ width, height }, Infinity);
	root.setAttribute('width', String(size.width));
	root.setAttribute('height', String(size.height));
	const style = (root as Element as SVGSVGElement).style;
	style?.removeProperty('width');
	style?.removeProperty('height');
	const blob = new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' });
	return { blob, size };
}

async function loadImage(source: Blob): Promise<HTMLImageElement> {
	const url = URL.createObjectURL(source);
	try {
		const image = new Image();
		image.src = url;
		await image.decode();
		return image;
	} finally {
		URL.revokeObjectURL(url);
	}
}

async function encode(
	image: HTMLImageElement,
	{ width, height }: Size,
	isVector: boolean,
	filename: string
): Promise<EmailImageResult> {
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	// A 2D canvas is sRGB and drawing converts into it, so the copy needs no
	// colour profile. An `<img>` is drawn the way the browser shows it, turned by
	// its EXIF data where the browser reads that.
	const context = canvas.getContext('2d');
	if (!context) return { ok: false, reason: 'unreadable' };
	context.imageSmoothingQuality = 'high';
	context.drawImage(image, 0, 0, width, height);

	const alpha = readAlpha(context.getImageData(0, 0, width, height).data);
	// Nothing drawn: an SVG that only appears through script.
	if (alpha === 'empty') return { ok: false, reason: 'unreadable' };
	// Flat shapes and text of a drawing get smudges from JPEG.
	const mimeType = isVector || alpha === 'partial' ? 'image/png' : 'image/jpeg';
	const blob = await new Promise<Blob | null>((resolve) =>
		canvas.toBlob(resolve, mimeType, JPEG_QUALITY)
	);
	if (!blob) return { ok: false, reason: 'unreadable' };
	const name = `${filename.replace(/\.[^.]+$/, '') || 'image'}.${mimeType === 'image/png' ? 'png' : 'jpg'}`;
	return { ok: true, file: new File([blob], name, { type: mimeType }), mimeType, width, height };
}

function readAlpha(pixels: Uint8ClampedArray): 'opaque' | 'partial' | 'empty' {
	let isOpaque = true;
	let isEmpty = true;
	for (let i = 3; i < pixels.length; i += 4) {
		if (pixels[i] !== 255) isOpaque = false;
		if (pixels[i] !== 0) isEmpty = false;
		if (!isOpaque && !isEmpty) return 'partial';
	}
	return isOpaque ? 'opaque' : 'empty';
}
