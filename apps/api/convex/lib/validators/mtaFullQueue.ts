import { v } from 'convex/values';

/**
 * The MTA's queue holds too much to take every kind of mail. The health snapshot
 * leaves it out while the queue has room, so the changing number of waiting
 * messages does not write the row on every poll, and for an MTA that does not
 * report its limits.
 */
export const mtaFullQueueValidator = v.object({
	// The least urgent mail it still turns away: `transactional` includes bulk mail.
	refuses: v.union(v.literal('bulk'), v.literal('transactional'), v.literal('all')),
	waiting: v.number(),
	// Campaign and automation mail among `waiting`.
	bulkWaiting: v.number(),
	// Refused above this many waiting messages.
	limit: v.number(),
});
