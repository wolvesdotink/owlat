/**
 * The contact page's stats card. The messages are the Activity tab's own
 * subscription, so the card must not open a second one for them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { useContactTimeline } from '../useContactTimeline';

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('useContactTimeline', () => {
	it('subscribes to the counts and to nothing else', () => {
		const asked: string[] = [];
		vi.stubGlobal('useConvexQuery', (query: FunctionReference<'query'>) => {
			asked.push(getFunctionName(query));
			return { data: ref({ totalMessages: 3 }), isLoading: ref(false) };
		});

		const { stats } = useContactTimeline(ref('ct_1') as never);

		expect(asked).toEqual(['contacts/timeline:getTimelineStats']);
		expect(stats.value).toEqual({ totalMessages: 3 });
	});
});
