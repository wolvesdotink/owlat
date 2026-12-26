import { plainTextToHtml } from '@owlat/ui/utils/pastedHtml';
import { isEditableTarget } from './canvasListboxNav';
import { pastedImage } from './textClipboard';

/**
 * Routes a paste on the canvas: an image, rich HTML, or plain text as
 * paragraphs. Without an `image` handler an image is left untouched for the
 * host. An image pasted into the inline text editor becomes a Block too: the
 * editor takes everything else and stops the event.
 */
export function routeCanvasPaste(
	event: ClipboardEvent,
	handlers: { image?: (file: File) => void; html: (html: string) => void }
): void {
	const data = event.clipboardData;
	if (!data) return;

	const target = event.target as HTMLElement;
	const isInField = isEditableTarget(target) && !target.closest('[data-inline-text]');
	if (isInField) return;

	const image = pastedImage(data);
	if (image) {
		if (!handlers.image) return;
		event.preventDefault();
		const file = image.getAsFile();
		if (file) handlers.image(file);
		return;
	}
	if (isEditableTarget(target)) return;

	const text = data.getData('text/plain');
	const html = data.getData('text/html') || (text?.trim() ? plainTextToHtml(text) : '');
	if (!html) return;
	event.preventDefault();
	// A host that attaches pasted files would add the picture of the same text.
	event.stopPropagation();
	handlers.html(html);
}
