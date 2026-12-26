import { onMounted, onUnmounted } from 'vue';

/** How long a press on a toolbar or menu has to register before the editor closes. */
const EXIT_DELAY_MS = 150;

/**
 * Closes a text editor a moment after it loses the focus.
 *
 * A press outside takes the focus right away, but it may be the start of a drag
 * that ends in this text. The moment is therefore counted from the end of the
 * press or drag, and a drop into the text brings the focus back before that.
 */
export function useBlurExit(exit: () => void) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let isPressed = false;
	let isDragging = false;
	/** The focus left while a press or drag was under way. */
	let isExitDue = false;

	function onBlur() {
		if (isPressed || isDragging) isExitDue = true;
		else timer = setTimeout(exit, EXIT_DELAY_MS);
	}

	function onFocus() {
		isExitDue = false;
		if (timer) clearTimeout(timer);
		timer = null;
	}

	function settle() {
		if (isPressed || isDragging || !isExitDue) return;
		isExitDue = false;
		timer = setTimeout(exit, EXIT_DELAY_MS);
	}

	function onPress() {
		isPressed = true;
		// A drag whose source left the page ends without `dragend`.
		isDragging = false;
	}

	// The browser cancels the pointer once a drag has started.
	function onRelease() {
		isPressed = false;
		settle();
	}

	function onDragstart() {
		isDragging = true;
	}

	function onDragend() {
		isDragging = false;
		settle();
	}

	const listeners = {
		pointerdown: onPress,
		pointerup: onRelease,
		pointercancel: onRelease,
		dragstart: onDragstart,
		dragend: onDragend,
	};

	// Captured, so a page part that stops these events is seen too.
	onMounted(() => {
		for (const [type, listener] of Object.entries(listeners))
			document.addEventListener(type, listener, true);
	});
	onUnmounted(() => {
		for (const [type, listener] of Object.entries(listeners))
			document.removeEventListener(type, listener, true);
		if (timer) clearTimeout(timer);
	});

	return { onBlur, onFocus };
}
