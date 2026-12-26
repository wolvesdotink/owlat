/**
 * The pure half of a send in engagement passes (`campaigns/engagementPasses.ts`).
 * `campaignSendOverDays.integration.test.ts` follows whole sends through it.
 */
import { describe, expect, it } from 'vitest';
import type { DestinationProviderKey } from '@owlat/shared/deliverabilityRouting';
import { DAY_MS } from '../../lib/constants';
import {
	engagementPassFor,
	isInEngagementPass,
	takeOrderedPage,
	type EngagementPass,
} from '../engagementPasses';

const START = Date.UTC(2026, 9, 25);
const PASSES: EngagementPass[] = ['high', 'medium', 'low', 'everyone'];

describe('engagementPassFor', () => {
	const fresh = { cursor: '' } as const;

	it('orders a walk whose audience does not fit, or may not fit, in today', () => {
		expect(engagementPassFor(fresh, { kind: 'exact', count: 101 }, 100)).toBe('high');
		expect(engagementPassFor(fresh, { kind: 'atLeast', count: 10 }, 100)).toBe('high');
		expect(engagementPassFor(fresh, { kind: 'unknown' }, 100)).toBe('high');
	});

	it('leaves a send that fits in today, or has no day budget, a plain walk', () => {
		expect(engagementPassFor(fresh, { kind: 'exact', count: 100 }, 100)).toBeUndefined();
		expect(engagementPassFor(fresh, { kind: 'exact', count: 9_000 }, undefined)).toBeUndefined();
	});

	it('orders the winner phase of an A/B test, never the test', () => {
		const size = { kind: 'exact', count: 9_000 } as const;
		expect(engagementPassFor({ ...fresh, variantMode: 'ab_test' }, size, 100)).toBeUndefined();
		expect(engagementPassFor({ ...fresh, variantMode: 'ab_winner' }, size, 100)).toBe('high');
	});

	it('gives a send that fits in today the last pass while a provider is narrowed', () => {
		const fits = { kind: 'exact', count: 100 } as const;
		expect(engagementPassFor(fresh, fits, 100, true)).toBe('everyone');
		expect(engagementPassFor({ ...fresh, variantMode: 'ab_test' }, fits, 100, true)).toBe(
			undefined
		);
	});

	it('gives a plain walk the last pass from where it stands once a provider is narrowed', () => {
		const size = { kind: 'exact', count: 100 } as const;
		expect(engagementPassFor({ cursor: 'c1' }, size, 100, true)).toBe('everyone');
		expect(
			engagementPassFor({ cursor: 'c1', variantMode: 'ab_test' }, size, 100, true)
		).toBeUndefined();
	});

	it('keeps what the walk started with', () => {
		const size = { kind: 'exact', count: 9_000 } as const;
		// Already past its first page without a pass: a plain walk to the end.
		expect(engagementPassFor({ cursor: 'c1' }, size, 100)).toBeUndefined();
		// The rest fits today, or the budget is gone: still ordered.
		const ordered = { cursor: '', engagementPass: 'low' } as const;
		expect(engagementPassFor(ordered, { kind: 'exact', count: 1 }, 100)).toBe('low');
		expect(engagementPassFor(ordered, size, undefined)).toBe('low');
	});
});

describe('isInEngagementPass', () => {
	const passesOf = (contact: Partial<Parameters<typeof isInEngagementPass>[0]>) =>
		PASSES.filter((pass) =>
			isInEngagementPass({ doiStatus: 'not_required', ...contact }, pass, START)
		);

	it('lowers the bar pass by pass, and has none on the last', () => {
		expect(passesOf({ engagementScore: 80 })).toEqual(PASSES);
		expect(passesOf({ engagementScore: 79 })).toEqual(['medium', 'low', 'everyone']);
		expect(passesOf({ engagementScore: 20 })).toEqual(['low', 'everyone']);
		expect(passesOf({ engagementScore: 19 })).toEqual(['everyone']);
	});

	it('leaves a contact without a usable score to the last pass', () => {
		expect(passesOf({})).toEqual(['everyone']);
		expect(passesOf({ engagementScore: 250 })).toEqual(['everyone']);
	});

	it('counts a recent double opt-in as medium, but not an old, open or vouched-for one', () => {
		const confirmed = { doiStatus: 'confirmed', doiConfirmedAt: START - 30 * DAY_MS } as const;
		expect(passesOf(confirmed)).toEqual(['medium', 'low', 'everyone']);
		expect(passesOf({ ...confirmed, doiConfirmedAt: confirmed.doiConfirmedAt - 1 })).toEqual([
			'everyone',
		]);
		expect(passesOf({ ...confirmed, doiStatus: 'pending' })).toEqual(['everyone']);
		expect(passesOf({ ...confirmed, doiAttestedSource: 'csv_admin' })).toEqual(['everyone']);
	});
});

describe('takeOrderedPage', () => {
	const recipients = [{ engagementScore: 81 }, { engagementScore: 99 }, { engagementScore: 90 }];
	const page = { nextCursor: 'c2', pageCandidates: 900 };

	it('takes the best of a page that offers more than the hop may send, and stays on it', () => {
		const taken = takeOrderedPage({ pass: 'high', cursor: 'c1', recipients, page, limit: 2 });
		expect(taken).toEqual({
			recipients: [{ engagementScore: 99 }, { engagementScore: 90 }],
			advance: { nextCursor: 'c1', pageCandidates: 0, engagementPass: 'high' },
		});
	});

	it('goes through the passes from the start of the index and ends after the last', () => {
		const end = { nextCursor: null, pageCandidates: 900 };
		const after = (pass: EngagementPass) =>
			takeOrderedPage({ pass, cursor: 'c1', recipients, page: end, limit: 3 }).advance;
		expect(PASSES.map(after)).toEqual([
			{ nextCursor: '', pageCandidates: 0, engagementPass: 'medium' },
			{ nextCursor: '', pageCandidates: 0, engagementPass: 'low' },
			{ nextCursor: '', pageCandidates: 0, engagementPass: 'everyone' },
			{ nextCursor: null, pageCandidates: 900, engagementPass: 'everyone' },
		]);
	});

	describe('while a provider has room for one', () => {
		const contact = (provider: DestinationProviderKey, engagementScore: number) => ({
			provider,
			engagementScore,
		});
		const offered = [contact('gmail', 50), contact('microsoft', 40), contact('microsoft', 90)];
		const take = (input: Partial<Parameters<typeof takeOrderedPage<(typeof offered)[0]>>[0]>) =>
			takeOrderedPage({
				pass: 'everyone',
				cursor: 'c1',
				recipients: offered,
				page,
				limit: 3,
				providers: { room: new Map([['microsoft', 1]]), of: (recipient) => recipient.provider },
				...input,
			});

		it('takes the best contact there, leaves the page and remembers the other', () => {
			expect(take({})).toEqual({
				recipients: [contact('microsoft', 90), contact('gmail', 50)],
				advance: {
					nextCursor: 'c2',
					pageCandidates: 900,
					engagementPass: 'everyone',
					heldBack: 'in_pass',
				},
			});
		});

		it('repeats the last pass until it leaves nobody out', () => {
			const end = { nextCursor: null, pageCandidates: 900 };
			const nobody = { page: end, recipients: [] };
			const over = { nextCursor: '', engagementPass: 'everyone', heldBack: 'pass_over' };
			expect(take({ page: end }).advance).toMatchObject(over);
			// Left out on an earlier page of the pass.
			expect(take({ ...nobody, heldBack: 'in_pass' }).advance).toMatchObject(over);
			// Left out by the pass before this one, which has come back for them.
			const last = take({ ...nobody, heldBack: 'pass_over' }).advance;
			expect(last.nextCursor).toBeNull();
			expect(last.heldBack).toBeUndefined();
		});

		it('remembers whom the pass left out while it stays on a page', () => {
			const stay = { limit: 1, heldBack: 'in_pass' } as const;
			expect(take(stay).advance).toMatchObject({ nextCursor: 'c1', heldBack: 'in_pass' });
		});

		it('notes whom an earlier pass left out without repeating a pass for them', () => {
			const { advance } = take({ pass: 'low' });
			expect(advance).toEqual({
				nextCursor: 'c2',
				pageCandidates: 0,
				engagementPass: 'low',
				heldBack: 'earlier',
			});
			expect(take({ pass: 'low', limit: 1 }).advance.heldBack).toBe('earlier');
			// The note stays while the last pass reads on, and does not outlive the walk.
			const nobody = { recipients: [], heldBack: 'earlier' } as const;
			expect(take(nobody).advance.heldBack).toBe('earlier');
			expect(take({ ...nobody, heldBack: 'pass_over' }).advance.heldBack).toBe('earlier');
			const last = take({ ...nobody, page: { nextCursor: null, pageCandidates: 900 } }).advance;
			expect(last.nextCursor).toBeNull();
			expect(last.heldBack).toBeUndefined();
		});
	});

	it.each(['high', 'everyone'] as const)(
		'ends the walk on the %s pass when the audience is lost',
		(pass) => {
			const { advance } = takeOrderedPage({
				pass,
				cursor: 'c1',
				recipients: [],
				page: { nextCursor: null, pageCandidates: 0, isAudienceLost: true },
				limit: 3,
				heldBack: 'in_pass',
			});
			expect(advance.nextCursor).toBeNull();
			expect(advance.heldBack).toBeUndefined();
		}
	);
});
