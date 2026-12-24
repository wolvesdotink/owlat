/**
 * Where each "needs you" row of the Marketing overview leads. The editor refuses
 * a campaign that is already sending, so one that paused itself has to open its
 * report, where it is resumed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { useMarketingNextUp } from '../useMarketingNextUp';

const candidates = ref<unknown[]>([]);

beforeEach(() => {
	vi.stubGlobal('useOrganizationQuery', (reference: FunctionReference<'query'>) => ({
		data:
			getFunctionName(reference) === 'campaigns/organization:listAttentionCandidates'
				? candidates
				: ref({ page: [] }),
		isLoading: ref(false),
		error: ref(null),
	}));
});

describe('useMarketingNextUp', () => {
	it('opens a paused campaign on its report and a stopped one in the editor', () => {
		const sendPause = { reason: 'complaints', pausedAt: 1, sent: 1000, count: 5 };
		candidates.value = [
			{ _id: 'c1', name: 'Paused', status: 'sending', sendPause, updatedAt: 2 },
			{ _id: 'c2', name: 'Stopped', status: 'cancelled', updatedAt: 1 },
		];
		expect(useMarketingNextUp().needsYou.value.map((row) => [row.reason, row.href])).toEqual([
			['send_paused', '/dashboard/campaigns/c1/report'],
			['send_stopped', '/dashboard/campaigns/c2/edit'],
		]);
	});
});
