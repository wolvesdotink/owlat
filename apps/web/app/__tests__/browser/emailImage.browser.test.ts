/**
 * Pictures converted for emails, by the real decoder and canvas: happy-dom has
 * neither. Every source is made here or is a few bytes long.
 */
import { describe, expect, it } from 'vitest';
import { MAX_EMAIL_IMAGE_WIDTH, toEmailImage } from '~/utils/emailImage';

const svg = (markup: string) => new Blob([markup], { type: 'image/svg+xml' });
const NS = 'xmlns="http://www.w3.org/2000/svg"';

async function converted(source: Blob, name = 'logo.svg') {
	const result = await toEmailImage(source, name);
	if (!result.ok) throw new Error(`not converted: ${result.reason}`);
	return result;
}

/** The colour at a point of the converted file, given as fractions of its size. */
async function pixel(file: File, x: number, y: number): Promise<number[]> {
	const bitmap = await createImageBitmap(file);
	const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
	const context = canvas.getContext('2d')!;
	context.drawImage(bitmap, 0, 0);
	return [
		...context.getImageData(Math.floor(bitmap.width * x), Math.floor(bitmap.height * y), 1, 1).data,
	];
}

/** Half red, half blue (left, right), or see-through where `blue` is left out. */
async function raster(type: string, width: number, height: number, blue = true): Promise<Blob> {
	const canvas = new OffscreenCanvas(width, height);
	const context = canvas.getContext('2d')!;
	context.fillStyle = '#ff0000';
	context.fillRect(0, 0, width / 2, height);
	context.fillStyle = '#0000ff';
	if (blue) context.fillRect(width / 2, 0, width / 2, height);
	return await canvas.convertToBlob({ type, quality: 1 });
}

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** `webp` with the animation bit of its extended header set. */
async function animated(webp: Blob): Promise<Blob> {
	const bytes = new Uint8Array(await webp.arrayBuffer());
	expect(String.fromCharCode(...bytes.slice(12, 16))).toBe('VP8X');
	bytes[20]! |= 0x02;
	return new Blob([bytes], { type: 'image/webp' });
}

describe('SVG', () => {
	it('becomes a PNG at twice the widest email, sharp and see-through', async () => {
		const result = await converted(
			svg(
				`<svg ${NS} width="24" height="12" viewBox="0 0 24 12"><rect width="12" height="12" fill="#00ff00"/></svg>`
			),
			'our.logo.svg'
		);
		expect(result).toMatchObject({ mimeType: 'image/png', width: MAX_EMAIL_IMAGE_WIDTH });
		expect(result.height).toBe(MAX_EMAIL_IMAGE_WIDTH / 2);
		expect(result.file).toMatchObject({ name: 'our.logo.png', type: 'image/png' });
		// Hard edges on both sides of the middle: drawn as shapes, not enlarged.
		expect(await pixel(result.file, 0.498, 0.5)).toEqual([0, 255, 0, 255]);
		expect(await pixel(result.file, 0.502, 0.5)).toEqual([0, 0, 0, 0]);
	});

	it.each([
		['only a viewBox', 'viewBox="0 0 40 10"', 4],
		['a relative width', 'width="100%" height="100%" viewBox="0 0 30 10"', 3],
		['only a height', 'height="10" viewBox="0 0 50 10"', 5],
		['a size in millimetres', 'width="20mm" height="10mm" viewBox="0 0 1 1"', 2],
		['a size in its style', 'style="width:10px;height:90px" viewBox="0 0 20 10"', 2],
		['no size at all', '', 2],
	])('keeps the proportions with %s', async (_case, attributes, ratio) => {
		const { width, height } = await converted(
			svg(`<svg ${NS} ${attributes}><rect width="9999" height="9999" fill="red"/></svg>`)
		);
		expect(width / height).toBeCloseTo(ratio, 1);
		expect(width).toBe(MAX_EMAIL_IMAGE_WIDTH);
	});

	it('runs nothing and loads nothing from the file', async () => {
		const marker = '__svgRan';
		const result = await converted(
			svg(
				`<svg ${NS} viewBox="0 0 10 10" onload="window.top.${marker}=1"><script>window.top.${marker}=1</script><rect width="10" height="10" fill="red"/><image href="${location.origin}/from-svg.png" width="5" height="5"/></svg>`
			)
		);
		expect(await pixel(result.file, 0.9, 0.9)).toEqual([255, 0, 0, 255]);
		expect(marker in window).toBe(false);
		expect(document.querySelector('svg')).toBeNull();
		expect(
			performance.getEntriesByType('resource').some(({ name }) => name.includes('from-svg'))
		).toBe(false);
	});

	it('is refused when it is broken or draws nothing', async () => {
		const refused = { ok: false, reason: 'unreadable' };
		expect(await toEmailImage(svg('<svg'), 'a.svg')).toEqual(refused);
		expect(await toEmailImage(svg('<html/>'), 'a.svg')).toEqual(refused);
		expect(await toEmailImage(svg(`<svg ${NS} viewBox="0 0 9 9"/>`), 'a.svg')).toEqual(refused);
	});
});

describe('WebP', () => {
	it('becomes a JPEG at its own size when it has no see-through part', async () => {
		const result = await converted(await raster('image/webp', 300, 200), 'photo.webp');
		expect(result).toMatchObject({ mimeType: 'image/jpeg', width: 300, height: 200 });
		expect(result.file.name).toBe('photo.jpg');
		const [red, , blue] = await pixel(result.file, 0.25, 0.5);
		expect(red).toBeGreaterThan(230);
		expect(blue).toBeLessThan(25);
	});

	it('becomes a PNG when part of it is see-through', async () => {
		const result = await converted(await raster('image/webp', 300, 200, false), 'photo.webp');
		expect(result.mimeType).toBe('image/png');
		expect((await pixel(result.file, 0.75, 0.5))[3]).toBe(0);
	});

	it('is made smaller when it is wider than an email needs', async () => {
		const result = await converted(await raster('image/webp', 4000, 1000), 'wide.webp');
		expect(result).toMatchObject({ width: MAX_EMAIL_IMAGE_WIDTH, height: 400 });
	});

	it('is left alone when it is animated', async () => {
		const source = await animated(await raster('image/webp', 30, 20));
		expect(await toEmailImage(source, 'party.webp')).toEqual({ ok: false, reason: 'animated' });
	});
});

describe('an animated SVG', () => {
	it.each([
		['animate', '<animate attributeName="x" from="0" to="9" dur="1s"/>', ''],
		['animateTransform', '<animateTransform attributeName="transform" type="rotate"/>', ''],
		['keyframes', '', '<style>@keyframes a { to { opacity: 0.5 } }</style>'],
	])('is left as it is (%s)', async (_name, inside, before) => {
		const source = svg(
			`<svg ${NS} width="20" height="10">${before}<rect width="10" height="10" fill="red">${inside}</rect></svg>`
		);
		expect(await toEmailImage(source, 'a.svg')).toEqual({ ok: false, reason: 'animated' });
	});
});

describe('other formats', () => {
	it('draws a picture turned the way its EXIF data says', async () => {
		// Chrome reads the orientation of a JPEG; others are drawn as they are stored.
		const jpeg = new Uint8Array(await (await raster('image/jpeg', 300, 200)).arrayBuffer());
		// A TIFF header and one entry: orientation 6, a quarter turn clockwise.
		const exif = [
			...ascii('Exif'),
			0,
			0,
			...ascii('II'),
			...new Uint8Array([
				42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
			]),
		];
		const turned = new Blob(
			[jpeg.slice(0, 2), new Uint8Array([0xff, 0xe1, 0, exif.length + 2, ...exif]), jpeg.slice(2)],
			{ type: 'image/jpeg' }
		);
		const result = await converted(turned, 'phone.jpg');
		expect(result).toMatchObject({ width: 200, height: 300 });
		// The left half of the file is the top half of the picture.
		expect((await pixel(result.file, 0.5, 0.25))[0]).toBeGreaterThan(230);
		expect((await pixel(result.file, 0.5, 0.75))[2]).toBeGreaterThan(230);
	});

	it('refuses what this browser cannot read, such as HEIC in Chrome', async () => {
		const heic = new Blob([new Uint8Array([0, 0, 0, 24, ...ascii('ftypheic'), 0, 0, 0, 0])], {
			type: 'image/heic',
		});
		expect(await toEmailImage(heic, 'IMG_1.heic')).toEqual({ ok: false, reason: 'unreadable' });
	});
});
