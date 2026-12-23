import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import { channelIcon, channelLabel, channelColor } from '~/composables/useUnifiedContactTimeline';

/**
 * A contact's message counts per channel, for the stats card. The messages
 * themselves are the Activity tab's own subscription (`UnifiedTimelineTab`).
 */
export function useContactTimeline(contactId: Ref<Id<'contacts'>>) {
	const { data: stats, isLoading: statsLoading } = useConvexQuery(
		api.contacts.timeline.getTimelineStats,
		() => ({ contactId: contactId.value })
	);

	return { stats, statsLoading, channelIcon, channelLabel, channelColor };
}
