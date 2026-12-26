// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { useBlurExit } from '../useBlurExit';

/**
 * A press outside the text takes its focus. It may be a click elsewhere, which
 * closes the editor and saves the text, or the start of a drag that ends in it.
 */
function open() {
	const exit = vi.fn();
	let editor!: ReturnType<typeof useBlurExit>;
	const wrapper = mount({
		setup() {
			editor = useBlurExit(exit);
			return () => null;
		},
	});
	return { exit, wrapper, ...editor };
}

const press = (init: PointerEventInit = {}) =>
	document.body.dispatchEvent(
		new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, ...init })
	);
const fire = (...types: string[]) => {
	for (const type of types)
		document.body.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
};
const move = (buttons: number) =>
	document.body.dispatchEvent(
		new PointerEvent('pointermove', { bubbles: true, isPrimary: true, buttons })
	);
const leaveWindow = () => window.dispatchEvent(new Event('blur'));

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe('useBlurExit', () => {
	it('closes after a blur without a press, unless the focus comes back', () => {
		const { exit, onBlur, onFocus } = open();
		onBlur();
		onFocus();
		vi.runAllTimers();
		expect(exit).not.toHaveBeenCalled();
		onBlur();
		vi.runAllTimers();
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it.each([
		['its release', () => fire('pointerup')],
		['a cancelled pointer', () => fire('pointercancel')],
		['a context menu', () => fire('contextmenu')],
		['another window', () => leaveWindow()],
		['a drag its target prevents', preventedDrag],
		['a prevented drag and a cancelled pointer', () => preventedDrag('pointercancel')],
		['a drag dropped elsewhere', () => fire('dragstart', 'pointercancel', 'dragend')],
		['a drag that cancels no pointer', () => fire('dragstart', 'dragend')],
		['a drag that never reports its end', lostDrag],
		['a release over a frame', () => move(0)],
		['a drag whose source left the page', () => (fire('dragstart', 'pointercancel'), move(0))],
	])('waits while a press outside is held, and closes after %s', (_end, end) => {
		const { exit, onBlur } = open();
		press();
		onBlur();
		move(1);
		vi.runAllTimers();
		expect(exit).not.toHaveBeenCalled();
		end();
		vi.runAllTimers();
		expect(exit).toHaveBeenCalledTimes(1);
	});

	function preventedDrag(end = 'pointerup') {
		const prevent = (event: Event) => event.preventDefault();
		document.body.addEventListener('dragstart', prevent, { once: true });
		fire('dragstart', end);
	}

	function lostDrag() {
		fire('dragstart', 'pointercancel');
		press();
		fire('pointerup');
	}

	it.each([
		['before', ['dragstart', 'pointercancel']],
		['after', ['pointercancel', 'dragstart']],
	])('stays open for a drag into the text that starts %s the pointer is cancelled', (_, start) => {
		const { exit, onBlur, onFocus } = open();
		press();
		onBlur();
		fire(...start);
		vi.runAllTimers();
		onFocus();
		fire('dragend');
		vi.runAllTimers();
		expect(exit).not.toHaveBeenCalled();
	});

	it.each([
		['a drag inside the text', () => (press(), fire('dragstart', 'dragend'))],
		['a selection that ends over a frame', () => (press(), move(0))],
		['a context menu in the text', () => (press({ button: 2 }), fire('contextmenu'))],
		['a second finger', () => press({ isPrimary: false })],
	])('closes after a later blur that follows %s', (_, before) => {
		const { exit, onBlur } = open();
		before();
		onBlur();
		vi.runAllTimers();
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it('leaves no timer behind', () => {
		const { wrapper, onBlur } = open();
		onBlur();
		expect(vi.getTimerCount()).toBe(1);
		wrapper.unmount();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		['pointermove', () => move(0)],
		['pointerup', () => fire('pointerup')],
		['pointercancel', () => fire('pointercancel')],
		['contextmenu', () => fire('contextmenu')],
		['dragend', () => fire('dragend')],
		['window blur', leaveWindow],
	])('leaves no %s listener behind', (_, end) => {
		const { wrapper, onBlur } = open();
		press();
		onBlur();
		wrapper.unmount();
		end();
		expect(vi.getTimerCount()).toBe(0);
	});
});
