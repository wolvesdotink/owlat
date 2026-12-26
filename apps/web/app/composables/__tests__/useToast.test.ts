import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useToast } from '../useToast';

describe('useToast', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		const { clearToasts } = useToast();
		clearToasts();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('showToast', () => {
		it('adds a toast with correct message and type', () => {
			const { showToast, toasts } = useToast();
			showToast('Hello', 'success');

			expect(toasts.value).toHaveLength(1);
			expect(toasts.value[0]!.message).toBe('Hello');
			expect(toasts.value[0]!.type).toBe('success');
			expect(toasts.value[0]!.id).toBeTruthy();
		});
	});

	describe('auto-dismiss', () => {
		it('removes toast after 3000ms', () => {
			const { showToast, toasts } = useToast();
			showToast('Temporary');

			expect(toasts.value).toHaveLength(1);

			vi.advanceTimersByTime(2999);
			expect(toasts.value).toHaveLength(1);

			vi.advanceTimersByTime(1);
			expect(toasts.value).toHaveLength(0);
		});
	});

	describe('removeToast', () => {
		it('does nothing for a non-existent id', () => {
			const { showToast, removeToast, toasts } = useToast();
			showToast('Only one');

			removeToast('non-existent-id');
			expect(toasts.value).toHaveLength(1);
		});
	});
});
