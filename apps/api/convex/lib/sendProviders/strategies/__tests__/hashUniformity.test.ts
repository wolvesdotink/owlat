/**
 * The mix hash — uniformity, and the "a caller cannot steer the arm" property.
 *
 * A biased bucket space is the quietest possible defect: the realised share
 * would simply not equal the configured one, every rate the controller derives
 * would be computed over skewed denominators, and nothing would ever throw.
 */

import { describe, it, expect } from 'vitest';
import {
	armBucketFor,
	bucketFor,
	calibrationBucketFor,
	hash32,
	MIX_BUCKET_SPACE,
} from '../adaptive_mix';
import { syntheticContactIds } from './fixtures';

const SAMPLE = 100_000;

/** Chi-square statistic of a bucket distribution over `binCount` equal bins. */
function chiSquareOfBuckets(buckets: ReadonlyArray<number | null>, binCount: number): number {
	const counts: number[] = Array.from({ length: binCount }, () => 0);
	const binWidth = MIX_BUCKET_SPACE / binCount;
	let total = 0;
	for (const bucket of buckets) {
		if (bucket === null) continue;
		const bin = Math.min(binCount - 1, Math.floor(bucket / binWidth));
		counts[bin] = (counts[bin] ?? 0) + 1;
		total += 1;
	}
	const expected = total / binCount;
	let statistic = 0;
	for (const count of counts) {
		const delta = count - expected;
		statistic += (delta * delta) / expected;
	}
	return statistic;
}

function chiSquare(keys: readonly string[], binCount: number): number {
	return chiSquareOfBuckets(
		keys.map((key) => bucketFor(key)),
		binCount
	);
}

describe('mix hash — uniformity', () => {
	it('distributes structured sequential ids uniformly (chi-square, 100 bins)', () => {
		const keys = syntheticContactIds(SAMPLE, 'seq');
		// df = 99. The 99.9th percentile of chi-square(99) is ~148; a hash that
		// leaves low-bit structure in sequential keys blows through this by
		// orders of magnitude.
		expect(chiSquare(keys, 100)).toBeLessThan(148);
	});

	it('avalanches: a one-character change moves the bucket', () => {
		let moved = 0;
		const ids = syntheticContactIds(2000, 'av');
		for (const id of ids) {
			if (bucketFor(id) !== bucketFor(`${id}x`)) moved += 1;
		}
		// Collisions are expected at a rate of ~1/10000; anything systematic
		// would show up as a large number of unchanged buckets.
		expect(moved).toBeGreaterThan(ids.length - 5);
	});

	it('stays inside the bucket space and is an unsigned 32-bit value', () => {
		for (const id of syntheticContactIds(1000, 'rng')) {
			const bucket = bucketFor(id);
			expect(Number.isInteger(bucket)).toBe(true);
			expect(bucket).toBeGreaterThanOrEqual(0);
			expect(bucket).toBeLessThan(MIX_BUCKET_SPACE);
			const raw = hash32(id);
			expect(raw).toBeGreaterThanOrEqual(0);
			expect(raw).toBeLessThan(2 ** 32);
		}
	});
});

describe('mix hash — a caller cannot steer the arm', () => {
	it('does not order buckets monotonically with a monotone input', () => {
		const buckets = syntheticContactIds(5000, 'mono').map((id) => bucketFor(id));
		let ascending = 0;
		for (let index = 1; index < buckets.length; index += 1) {
			if ((buckets[index] ?? 0) > (buckets[index - 1] ?? 0)) ascending += 1;
		}
		// A monotone (or nearly monotone) mapping would sit near 1.0 or 0.0.
		expect(Math.abs(ascending / (buckets.length - 1) - 0.5)).toBeLessThan(0.05);
	});

	it('separates the arm and calibration partitions', () => {
		// Both draws come from the same key material and MUST NOT agree, or the
		// calibration slice would be a deterministic function of the arm. Asked
		// through the exported helpers so the two partitions cannot drift into
		// agreement behind the test's back.
		const ids = syntheticContactIds(20_000, 'sep');
		let agree = 0;
		for (const contactId of ids) {
			const recipient = { contactId, campaignId: 'cmp' };
			const armBucket = armBucketFor(recipient, 1);
			const sliceBucket = calibrationBucketFor(recipient, 1);
			if (armBucket === sliceBucket) agree += 1;
		}
		// Independent draws collide at ~1/10000.
		expect(agree).toBeLessThan(20);
	});
});
