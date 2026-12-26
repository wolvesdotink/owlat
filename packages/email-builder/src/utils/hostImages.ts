/**
 * Shows images whose address only the host can load.
 *
 * A picture attached to a message is `<img src="cid:…">` in the block's HTML, as
 * in the mail that goes out, and a browser has no answer for that. The host's
 * `imageUrl` handler gives the URL to show it from. That URL is for the screen
 * alone (it expires), so an editor's HTML gets the written address back before
 * it is stored.
 */

const IMAGE = /<img\b[^>]*>/gi;
const SRC = /\ssrc="([^"]*)"/i;
const WRITTEN_SRC = /\sdata-written-src="([^"]*)"/i;

type ImageUrl = ((src: string) => string | undefined) | undefined;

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
