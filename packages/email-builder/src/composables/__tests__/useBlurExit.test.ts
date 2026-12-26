// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { useBlurExit } from '../useBlurExit';

/**
 * A press outside the text takes its focus. It may be a click elsewhere, which
 * closes the editor, or the start of a drag that ends in the text.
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

const fire = (...types: string[]) => {
	for (const type of types) document.body.dispatchEvent(new Event(type, { bubbles: true }));
};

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

	it.each([['pointerup'], ['pointercancel']])('closes after a press that ends with %s', (end) => {
		const { exit, onBlur } = open();
		fire('pointerdown');
		onBlur();
		vi.runAllTimers();
		expect(exit).not.toHaveBeenCalled();
		fire(end);
		vi.runAllTimers();
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it('stays open for a drag that ends in the text', () => {
		const { exit, onBlur, onFocus } = open();
		fire('pointerdown');
		onBlur();
		fire('dragstart', 'pointercancel');
		vi.runAllTimers();
		onFocus();
		fire('dragend');
		vi.runAllTimers();
		expect(exit).not.toHaveBeenCalled();
	});

	it('closes after a drag that ends elsewhere', () => {
		const { exit, onBlur } = open();
		fire('pointerdown');
		onBlur();
		fire('dragstart', 'pointercancel', 'dragend');
		vi.runAllTimers();
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it('closes with the next press when the drag never reported its end', () => {
		const { exit, onBlur } = open();
		fire('pointerdown');
		onBlur();
		fire('dragstart', 'pointercancel', 'pointerdown', 'pointerup');
		vi.runAllTimers();
		expect(exit).toHaveBeenCalledTimes(1);
	});

	it('leaves no timer or listener behind', () => {
		const { exit, wrapper, onBlur } = open();
		onBlur();
		wrapper.unmount();
		expect(vi.getTimerCount()).toBe(0);
		fire('pointerdown', 'pointerup');
		vi.runAllTimers();
		expect(exit).not.toHaveBeenCalled();
	});
});
