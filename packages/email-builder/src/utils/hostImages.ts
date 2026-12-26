/**
 * Shows images whose address only the host can load.
 *
 * A picture attached to a message is `<img src="cid:…">` in the block's HTML, as
 * in the mail that goes out, and a browser has no answer for that. The host's
 * `imageUrl` handler gives the URL to show it from. That URL is for the screen
 * alone (it expires), so an editor's HTML gets the written address back before
 * it is stored.
 *
 * A paste brings such a URL too, from one of the editors or from the host's own.
 */

const IMAGE = /<img\b[^>]*>/gi;
const SRC = /\ssrc="([^"]*)"/i;
const WRITTEN_SRC = /\sdata-written-src="([^"]*)"/i;

export type ImageUrl = ((src: string) => string | undefined) | undefined;

const attributeValue = (url: string) => url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** `html` with every image the host knows pointed at the URL it can be shown from. */
export function showHostImages(html: string, imageUrl: ImageUrl): string {
	if (!imageUrl) return html;
	return html.replace(IMAGE, (image) => {
		const written = SRC.exec(image)?.[1];
		const url = written ? imageUrl(written) : undefined;
		if (!url) return image;
		return image.replace(SRC, () => ` src="${attributeValue(url)}" data-written-src="${written}"`);
	});
}

/** The reverse: `html` with the addresses as they were written. */
export function writtenHostImages(html: string): string {
	return html.replace(IMAGE, (image) => {
		const written = WRITTEN_SRC.exec(image)?.[1];
		if (written === undefined) return image;
		return image.replace(WRITTEN_SRC, '').replace(SRC, () => ` src="${written}"`);
	});
}

/** The address a copied image had in the message: marked here, or by the host's editor. */
function copiedAddress(image: Element): string | null {
	const cid = image.getAttribute('data-inline-cid');
	return image.getAttribute('data-written-src') ?? (cid ? `cid:${cid}` : null);
}

/**
 * The pasted `html` with the address of every image the host knows, as `copied`,
 * the clipboard's HTML it was made from, still tells it. An image of another
 * message is not known here and keeps its URL.
 */
export function pastedHostImages(html: string, copied: string, imageUrl: ImageUrl): string {
	if (!imageUrl || !/<img\b/i.test(html)) return html;
	const imagesOf = (source: string) => {
		const { body } = new DOMParser().parseFromString(source, 'text/html');
		return { body, images: [...body.querySelectorAll('img')] };
	};
	const written = new Map<string, string>();
	for (const image of imagesOf(copied).images) {
		const src = image.getAttribute('src');
		const address = copiedAddress(image);
		if (src && address && imageUrl(address)) written.set(src, address);
	}
	if (written.size === 0) return html;
	const { body, images } = imagesOf(html);
	for (const image of images) {
		const address = written.get(image.getAttribute('src') ?? '');
		if (!address) continue;
		image.setAttribute('src', address);
		image.removeAttribute('data-written-src');
	}
	return body.innerHTML;
}
