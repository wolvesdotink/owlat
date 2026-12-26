import { describe, it, expect } from 'vitest';
import { pickAdjacentMessageId } from '../postboxAutoAdvance';

const ids = ['a', 'b', 'c', 'd'];

describe('pickAdjacentMessageId', () => {
	describe("mode 'next'", () => {
		it('picks the following id from the middle of the list', () => {
			expect(pickAdjacentMessageId(ids, 'b', 'next')).toBe('c');
		});

		it('picks the second id when the first is triaged', () => {
			expect(pickAdjacentMessageId(ids, 'a', 'next')).toBe('b');
		});

		it('falls back to null (back-to-list) at the end of the list', () => {
			expect(pickAdjacentMessageId(ids, 'd', 'next')).toBeNull();
		});
	});

	describe("mode 'previous'", () => {
		it('picks the preceding id from the middle of the list', () => {
			expect(pickAdjacentMessageId(ids, 'c', 'previous')).toBe('b');
		});

		it('falls back to null (back-to-list) at the start of the list', () => {
			expect(pickAdjacentMessageId(ids, 'a', 'previous')).toBeNull();
		});
	});

	describe("mode 'back-to-list'", () => {
		it('always returns null, even with adjacent ids available', () => {
			expect(pickAdjacentMessageId(ids, 'b', 'back-to-list')).toBeNull();
		});
	});

	describe('degenerate inputs', () => {
		it('returns null when the current id is not in the list', () => {
			expect(pickAdjacentMessageId(ids, 'zz', 'next')).toBeNull();
			expect(pickAdjacentMessageId(ids, 'zz', 'previous')).toBeNull();
		});
	});
});
