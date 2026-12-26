/**
 * Guard for the embedding-dimension / vector-index coupling. The schema vector
 * index is fixed at EMBEDDING_DIMENSIONS. The default local embedder
 * (nomic-embed-text) is narrower, so narrower vectors are zero-padded — which
 * must not change how they rank — and only a WIDER vector fails loudly.
 */

import { describe, it, expect } from 'vitest';
import { toIndexVector } from '../llmProvider';
import { EMBEDDING_DIMENSIONS } from '../constants';

describe('toIndexVector', () => {
	it('passes a correctly-sized vector through unchanged', () => {
		const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => i / 10);
		expect(toIndexVector(vector)).toEqual(vector);
	});

	it('zero-pads a 768-dim vector (the default local embedder) to the index width', () => {
		const vector = toIndexVector(new Float32Array(768).fill(0.5));
		expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
		expect(vector.slice(0, 768).every((x) => x === 0.5)).toBe(true);
		expect(vector.slice(768).every((x) => x === 0)).toBe(true);
	});

	it('throws on a too-wide vector and names the index width', () => {
		expect(() => toIndexVector(Array.from({ length: 3072 }, () => 0))).toThrow(
			String(EMBEDDING_DIMENSIONS)
		);
	});

	it('throws on an empty vector', () => {
		expect(() => toIndexVector([])).toThrow();
	});
});
