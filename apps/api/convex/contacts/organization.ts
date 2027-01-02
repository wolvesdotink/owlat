import { paginationOptsValidator, type PaginationResult } from 'convex/server';
import { v } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import { batchGet } from '../_utils/batchLoader';
import { authedQuery } from '../lib/authedFunctions';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { contactSearchMatcher, redactContactCapabilityFields, type PublicContact } from './listing';

// The reads below feed the contacts page's CSV export and its "select
// all" bulk actions, which are owner/admin only, like the full-workspace export
// (`auth.accountManagement.exportContactsForOrganization`). An editor still
// browses contacts one page at a time through `contacts.list`.
const EXPORT_DENIED = 'Only owners and admins can export contacts';

/**
 * The most matches one search can answer completely. A search that reaches
 * 1,024 documents fails when it asks for more, and its pages end there as if
 * nothing followed, so a full result of this size may be missing matches.
 */
const SEARCH_MATCH_LIMIT = 1_023;

/**
 * One page of the contacts export; the client follows the cursor to the end and
 * sorts. A page can hold fewer rows than it scanned.
 *
 * A search is answered by the index, in one page, while the index can answer it
 * completely. Above that the pages walk every live contact and match it the way
 * the index does.
 */
export const listExportPage = authedQuery({
	args: {
		search: v.optional(v.string()),
		paginationOpts: paginationOptsValidator,
	},
	handler: async (ctx, args, session): Promise<PaginationResult<PublicContact>> => {
		requirePermission(hasPermission(session.role, 'contacts:manage'), EXPORT_DENIED);
		const search = args.search?.toLowerCase().trim();

		if (search && args.paginationOpts.cursor === null) {
			const matches = await ctx.db
				.query('contacts')
				.withSearchIndex('search_contacts', (q) =>
					q.search('searchableText', search).eq('deletedAt', undefined)
				)
				.take(SEARCH_MATCH_LIMIT);
			if (matches.length < SEARCH_MATCH_LIMIT) {
				return {
					page: matches.map(redactContactCapabilityFields),
					isDone: true,
					continueCursor: '',
				};
			}
		}

		const result = await ctx.db
			.query('contacts')
			.withIndex('by_deleted_at_and_created_at', (q) => q.eq('deletedAt', undefined))
			.paginate(args.paginationOpts);
		const isMatch = search ? contactSearchMatcher(search) : () => true;
		return { ...result, page: result.page.filter(isMatch).map(redactContactCapabilityFields) };
	},
});

/**
 * The contacts of a selection, for its export. Missing and soft-deleted
 * (GDPR-erased) contacts are left out. The client sends the ids in chunks.
 */
export const getForExport = authedQuery({
	args: { contactIds: v.array(v.id('contacts')) },
	handler: async (ctx, args, session): Promise<PublicContact[]> => {
		requirePermission(hasPermission(session.role, 'contacts:manage'), EXPORT_DENIED);
		const contacts = await batchGet(ctx, args.contactIds);
		return [...contacts.values()]
			.filter((c): c is Doc<'contacts'> => c !== null && c.deletedAt === undefined)
			.map(redactContactCapabilityFields);
	},
});

// Serves open tabs and installed desktop apps that do not page their export
// yet (`listExportPage`). It fails above 8,192 contacts, Convex's limit for one
// array, and for a search with 1,024 matches or more: its result has no field
// to say that it is incomplete, so a lower cap would hide the missing rows.
export const listForExportByOrganization = authedQuery({
	args: {
		search: v.optional(v.string()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(hasPermission(session.role, 'contacts:manage'), EXPORT_DENIED);
		const search = args.search?.toLowerCase().trim();

		let contacts;

		if (search && search.length > 0) {
			// Use search index for filtered exports. Soft-deleted (GDPR-erased)
			// contacts must never re-surface in an export — filter on the
			// `deletedAt` filterField of the search index.
			contacts = await ctx.db
				.query('contacts')
				.withSearchIndex('search_contacts', (q) =>
					q.search('searchableText', search).eq('deletedAt', undefined)
				)
				.take(10000);
		} else {
			// Export contacts with safety limit to prevent unbounded queries.
			// Ride the soft-delete browse index so erased rows are excluded.
			contacts = await ctx.db
				.query('contacts')
				.withIndex('by_deleted_at_and_created_at', (q) => q.eq('deletedAt', undefined))
				.take(10000);
		}

		// Sort by email for consistent export. Email is optional on the
		// `contacts` table — emailless contacts sort to the front via empty
		// string, keeping the order stable across runs.
		contacts.sort((a, b) => (a.email ?? '').localeCompare(b.email ?? ''));

		// Capability fields (doiConfirmationToken / doiTokenExpiresAt) authorize
		// consent transitions and must never ride an export — same contract as
		// the GDPR export query and the listing engine's redact hook.
		return contacts.map(redactContactCapabilityFields);
	},
});

// Query to get all property values for multiple contacts (for export)
export const getPropertyValuesForContacts = authedQuery({
	args: {
		contactIds: v.array(v.id('contacts')),
	},
	handler: async (ctx, args, session) => {
		requirePermission(hasPermission(session.role, 'contacts:manage'), EXPORT_DENIED);
		if (args.contactIds.length === 0) {
			return {};
		}

		const result: Record<string, Record<string, string>> = {};

		// Every contact is independent, so the export reads them in parallel
		// rather than one contact-then-values round trip at a time.
		const perContact = await Promise.all(
			args.contactIds.map(async (contactId) => {
				const contact = await ctx.db.get(contactId);
				// Skip missing or soft-deleted (GDPR-erased) contacts — their
				// property values must not re-surface in an export.
				if (!contact || contact.deletedAt !== undefined) return null;

				const values = await ctx.db
					.query('contactPropertyValues')
					.withIndex('by_contact', (q) => q.eq('contactId', contactId))
					.collect(); // bounded: one contact's property values
				return { contactId, values };
			})
		);

		for (const entry of perContact) {
			if (!entry) continue;
			const values: Record<string, string> = {};
			for (const value of entry.values) {
				values[value.propertyId] = value.value;
			}
			result[entry.contactId] = values;
		}

		return result;
	},
});

// Cap on "select all matching": the most elements Convex lets one array hold.
// `truncated` tells the caller that more contacts may match, so it can warn the
// user rather than silently scope a destructive bulk action to the first ones.
// A search stops at what the index can answer.
const SELECT_ALL_LIMIT = 8_192;

// Query to get all contact IDs (for bulk selection, HTTP API)
// token-safe: returns contact ids and a truncation flag, no row fields.
export const listAllIdsByOrganization = authedQuery({
	args: {
		search: v.optional(v.string()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(hasPermission(session.role, 'contacts:manage'), EXPORT_DENIED);
		const search = args.search?.toLowerCase().trim();

		// Soft-deleted (GDPR-erased) contacts must never be included in a bulk
		// "select all" — filter on the search-index filterField / browse index.
		const limit = search ? SEARCH_MATCH_LIMIT : SELECT_ALL_LIMIT;
		const contacts = search
			? await ctx.db
					.query('contacts')
					.withSearchIndex('search_contacts', (q) =>
						q.search('searchableText', search).eq('deletedAt', undefined)
					)
					.take(limit)
			: await ctx.db
					.query('contacts')
					.withIndex('by_deleted_at_and_created_at', (q) => q.eq('deletedAt', undefined))
					.take(limit);

		return {
			ids: contacts.map((c) => c._id),
			truncated: contacts.length >= limit,
		};
	},
});
