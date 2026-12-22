import type { Doc } from '../_generated/dataModel';
import type { ListingDescriptor } from '../lib/listing';
import { CAMPAIGN_STATUSES } from '../lib/convexValidators';

/** A campaign as a list shows it: without the sent email's archived HTML. */
type CampaignListRow = Omit<Doc<'campaigns'>, 'archiveHtmlContent'>;

/**
 * Campaign listing descriptor. Search routes through
 * `search_campaigns` (status is a filterField); status-filtered browse routes
 * through the `by_deleted_at_and_status_and_updated_at` compound index,
 * index-native and updatedAt-ordered. The count zoo collapses into two facets.
 * A campaign in Recently deleted is in none of them: `softDelete` pins
 * `deletedAt === undefined` inside every index range and search.
 */
export const campaignListing: ListingDescriptor<
	'campaigns',
	Record<never, never>,
	CampaignListRow
> = {
	table: 'campaigns',
	search: {
		index: 'search_campaigns',
		field: 'searchableText',
		filterFields: ['status', 'deletedAt'],
	},
	browse: {
		index: 'by_deleted_at_and_updated_at',
		order: 'desc',
		filterIndexes: { status: 'by_deleted_at_and_status_and_updated_at' },
		sortIndexes: { updatedAt: 'by_deleted_at_and_updated_at' },
	},
	sortKeys: ['updatedAt'],
	filters: ['status'],
	softDelete: true,
	// Every sent campaign keeps a copy of its whole email for the public archive
	// page. A list of 100 would send all of them, again on every stats update.
	redact: ({ archiveHtmlContent: _archiveHtml, ...row }) => row,
	facets: {
		total: { kind: 'indexCount', index: 'by_deleted_at_and_updated_at' },
		byStatus: {
			kind: 'groupBy',
			field: 'status',
			buckets: CAMPAIGN_STATUSES,
			index: 'by_deleted_at_and_status_and_updated_at',
			counter: 'campaignStatus',
		},
	},
};
