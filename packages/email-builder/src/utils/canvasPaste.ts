/**
 * Routes a paste on the canvas: an image first, then rich HTML, then plain text
 * as paragraphs. Without an `image` handler a paste holding an image is left
 * untouched for the host, its HTML included, so it is not inserted twice.
 */
export function routeCanvasPaste(
	event: ClipboardEvent,
	handlers: { image?: (file: File) => void; html: (html: string) => void }
): void {
	// Don't intercept paste inside contenteditable (inline text editors)
	const target = event.target as HTMLElement;
	if (target.isContentEditable || target.closest('[contenteditable="true"]')) return;

	const data = event.clipboardData;
	if (!data) return;

	// 1. Image paste
	const items = data.items;
	if (items) {
		for (let i = 0; i < items.length; i++) {
			const item = items[i]!;
			if (item.type.startsWith('image/')) {
				if (!handlers.image) return;
				event.preventDefault();
				const file = item.getAsFile();
				if (file) handlers.image(file);
				return;
			}
		}
	}

	// 2. Rich HTML paste
	const html = data.getData('text/html');
	if (html) {
		event.preventDefault();
		handlers.html(html);
		return;
	}

	// 3. Plain text fallback
	const text = data.getData('text/plain');
	if (text?.trim()) {
		event.preventDefault();
		const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
		const wrapped = escaped
			.split(/\n{2,}/)
			.map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
			.join('');
		handlers.html(wrapped);
	}
}
