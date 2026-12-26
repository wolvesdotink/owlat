import { onMounted, onUnmounted } from 'vue';

/** How long a press on a toolbar or menu has to register before the editor closes. */
const EXIT_DELAY_MS = 150;

/**
 * Closes a text editor a moment after it loses the focus.
 *
 * A press outside takes the focus right away, but it may be the start of a drag
 * that ends in this text. The moment is therefore counted from the end of the
 * press or drag, and a drop into the text brings the focus back before that.
 *
 * Closing is what saves the text, so anything that may have ended the press or
 * drag counts as its end: browsers differ in which of these events they send.
 */
export function useBlurExit(exit: () => void) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let isPressed = false;
	let drag: Event | null = null;
	/** The focus left while a press or drag was under way. */
	let isExitDue = false;

	function startTimer() {
		isExitDue = false;
		timer = setTimeout(exit, EXIT_DELAY_MS);
	}

	function stopTimer() {
		if (timer) clearTimeout(timer);
		timer = null;
	}

	function onBlur() {
		if (isPressed || drag) isExitDue = true;
		else startTimer();
	}

	function onFocus() {
		isExitDue = false;
		stopTimer();
	}

	function onPress(event: PointerEvent) {
		// Another button opens a menu, which can swallow the release.
		if (!event.isPrimary || event.button !== 0) return;
		isPressed = true;
		drag = null;
	}

	function onRelease() {
		isPressed = false;
		drag = null;
		if (isExitDue) startTimer();
	}

	// A drag cancels the pointer and ends with `dragend`. One that its target
	// prevented never began.
	function onCancel() {
		if (!drag || drag.defaultPrevented) onRelease();
	}

	// A release over a frame, or a drag whose source left the page, reports no
	// end here. The next move does, and no pointer moves during a drag.
	function onMove(event: PointerEvent) {
		if ((isPressed || drag) && !(event.buttons & 1)) onRelease();
	}

	function onDragstart(event: DragEvent) {
		drag = event;
		if (!timer) return;
		stopTimer();
		isExitDue = true;
	}

	// Captured, so a page part that stops these events is seen too. The window's
	// own blur is not: a captured one would report every element's.
	onMounted(() => {
		document.addEventListener('pointerdown', onPress, true);
		document.addEventListener('pointermove', onMove, true);
		document.addEventListener('pointerup', onRelease, true);
		document.addEventListener('pointercancel', onCancel, true);
		document.addEventListener('contextmenu', onRelease, true);
		document.addEventListener('dragstart', onDragstart, true);
		document.addEventListener('dragend', onRelease, true);
		window.addEventListener('blur', onRelease);
	});
	onUnmounted(() => {
		document.removeEventListener('pointerdown', onPress, true);
		document.removeEventListener('pointermove', onMove, true);
		document.removeEventListener('pointerup', onRelease, true);
		document.removeEventListener('pointercancel', onCancel, true);
		document.removeEventListener('contextmenu', onRelease, true);
		document.removeEventListener('dragstart', onDragstart, true);
		document.removeEventListener('dragend', onRelease, true);
		window.removeEventListener('blur', onRelease);
		stopTimer();
	});

	return { onBlur, onFocus };
}
