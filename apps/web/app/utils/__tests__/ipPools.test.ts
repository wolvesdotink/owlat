import { describe, expect, it } from 'vitest';
import {
	poolEnvValues,
	poolLinks,
	poolProblems,
	poolRows,
	poolsFromRows,
	withPoolDraft,
} from '../ipPools';

const A = '203.0.113.10';
const B = '203.0.113.11';
const NEW = '203.0.113.12';
const V6 = '2a01:4f8:c0c:1::25';
const CURRENT = { transactional: [A], campaign: [B] };

describe('the sending IP draft', () => {
	it('lays every kind of change over the current pools', () => {
		let draft = withPoolDraft(CURRENT, {}, A, ['transactional', 'campaign']);
		draft = withPoolDraft(CURRENT, draft, B, []);
		draft = withPoolDraft(CURRENT, draft, NEW, ['campaign']);
		const rows = poolRows(CURRENT, draft);
		expect(rows).toEqual([
			{ ip: A, pools: ['transactional', 'campaign'], change: 'moved' },
			{ ip: B, pools: ['campaign'], change: 'removed' },
			{ ip: NEW, pools: ['campaign'], change: 'added' },
		]);
		expect(poolEnvValues(poolsFromRows(rows))).toEqual({
			IP_POOLS_TRANSACTIONAL: A,
			IP_POOLS_CAMPAIGN: `${A},${NEW}`,
		});
	});

	it('forgets an edit that was made back by hand', () => {
		const removed = withPoolDraft(CURRENT, {}, B, []);
		expect(withPoolDraft(CURRENT, removed, B, ['campaign'])).toEqual({});
		const added = withPoolDraft(CURRENT, {}, NEW, ['campaign']);
		expect(withPoolDraft(CURRENT, added, NEW, [])).toEqual({});
	});

	it('has nothing left to change once the mail server reports the draft', () => {
		const draft = withPoolDraft(CURRENT, {}, NEW, ['campaign']);
		const rows = poolRows({ transactional: [A], campaign: [B, NEW] }, draft);
		expect(rows.every((row) => row.change === 'none')).toBe(true);
	});

	it('names the pools the mail server would not start with', () => {
		expect(poolProblems({ transactional: [], campaign: [V6] })).toEqual([
			{ pool: 'transactional', reason: 'empty' },
			{ pool: 'campaign', reason: 'ipv4' },
		]);
		expect(poolProblems({ transactional: [A], campaign: [B, V6] })).toEqual([]);
	});
});

describe('poolLinks', () => {
	it('tells a sending address from a held and a planned one', () => {
		const rows = poolRows(CURRENT, { [NEW]: ['campaign'], [A]: ['transactional', 'campaign'] });
		expect(poolLinks(rows, CURRENT, (ip) => ip === A)).toEqual([
			{ pool: 'transactional', ip: A, kind: 'sending' },
			{ pool: 'campaign', ip: A, kind: 'planned' },
			{ pool: 'campaign', ip: B, kind: 'held' },
			{ pool: 'campaign', ip: NEW, kind: 'planned' },
		]);
	});

	it('shows campaigns borrowing when none of their own addresses can send', () => {
		expect(poolLinks(poolRows(CURRENT, {}), CURRENT, (ip) => ip === A)).toContainEqual({
			pool: 'campaign',
			ip: A,
			kind: 'borrowed',
		});
	});
});
