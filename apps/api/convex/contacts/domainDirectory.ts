/**
 * The domains the workspace's contacts write from, kept on one row.
 *
 * Every hosted delivery compares the sender's domain with them
 * (`mail/senderHeuristics.ts`). Reading the contacts themselves would cost up
 * to {@link CONTACT_WINDOW} whole documents per message, and would put them all
 * in the delivery mutation's read set, where any contact write conflicts with it.
 *
 * The row always equals a scan of the window: the oldest `CONTACT_WINDOW` live
 * contacts. A new contact is appended while the window has room; a contact that
 * leaves it, or changes domain inside it, drops the row, and the next delivery
 * scans once and stores it again. `recordContactGrowth` and
 * `changeContactEmail` call the hooks in the contact's own transaction.
 */

import { extractHeaderDomain, registrableDomain } from '@owlat/email-scanner';
import type { Doc } from '../_generated/dataModel';
import type { DatabaseReader, MutationCtx } from '../_generated/server';

/**
 * Contacts whose domains are known. A domain past the window costs a secondary
 * badge line, never a false security claim.
 */
export const CONTACT_WINDOW = 2000;

/**
 * The row is scanned afresh once a day. A release without these hooks (a
 * rollback) writes contacts and leaves the row behind.
 */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function contactDomain(email: string | undefined): string | undefined {
	const domain = email ? extractHeaderDomain(email) : undefined;
	return domain ? registrableDomain(domain) : undefined;
}

async function loadDirectory(db: DatabaseReader): Promise<Doc<'contactDomainDirectory'> | null> {
	return await db.query('contactDomainDirectory').first(); // singleton
}

/** Distinct contact domains, in the order their first contact was created. */
export async function readContactDomains(ctx: MutationCtx): Promise<readonly string[]> {
	const now = Date.now();
	const stored = await loadDirectory(ctx.db);
	if (stored && now - stored.scannedAt < MAX_AGE_MS) return stored.domains;

	const contacts = await ctx.db
		.query('contacts')
		.withIndex('by_deleted_at', (q) => q.eq('deletedAt', undefined))
		.take(CONTACT_WINDOW);
	const domains = new Set<string>();
	for (const contact of contacts) {
		const domain = contactDomain(contact.email);
		if (domain) domains.add(domain);
	}
	const row = {
		domains: [...domains],
		contactCount: contacts.length,
		windowEnd:
			contacts.length === CONTACT_WINDOW ? contacts[contacts.length - 1]!._creationTime : undefined,
		scannedAt: now,
	};
	if (stored) await ctx.db.replace(stored._id, row);
	else await ctx.db.insert('contactDomainDirectory', row);
	return row.domains;
}

/** A live contact was inserted; it is the newest, so it joins at the end. */
export async function noteContactAdded(
	ctx: MutationCtx,
	contact: { email?: string }
): Promise<void> {
	const stored = await loadDirectory(ctx.db);
	if (!stored || stored.windowEnd !== undefined) return;
	if (stored.contactCount + 1 >= CONTACT_WINDOW) {
		// The window is full with this contact: let the next scan find its end.
		await ctx.db.delete(stored._id);
		return;
	}
	const domain = contactDomain(contact.email);
	await ctx.db.patch(stored._id, {
		contactCount: stored.contactCount + 1,
		...(domain && !stored.domains.includes(domain) ? { domains: [...stored.domains, domain] } : {}),
	});
}

/** A live contact was deleted. Without a creation time it counts as in the window. */
export async function noteContactRemoved(
	ctx: MutationCtx,
	contact: { _creationTime?: number }
): Promise<void> {
	const stored = await loadDirectory(ctx.db);
	if (!stored) return;
	const isPastWindow =
		stored.windowEnd !== undefined &&
		contact._creationTime !== undefined &&
		contact._creationTime > stored.windowEnd;
	if (!isPastWindow) await ctx.db.delete(stored._id);
}

/** A live contact's address is changing to `email`. */
export async function noteContactEmailChanged(
	ctx: MutationCtx,
	contact: Doc<'contacts'>,
	email: string
): Promise<void> {
	if (contactDomain(contact.email) === contactDomain(email)) return;
	await noteContactRemoved(ctx, contact);
}
