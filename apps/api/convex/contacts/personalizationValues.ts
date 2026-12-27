/**
 * A contact's own property values for the emails that use them: what a campaign
 * page and an automation step put into `{{key}}` next to the built-in email,
 * first name and last name.
 *
 * Values are read only for the properties an email uses, so an email without
 * one costs no query, and by point reads in queries of a bounded size, so the
 * cost follows the recipients of the page and never the size of the column.
 */

import { CONTACT_CONDITION_VARIABLES } from '@owlat/shared/sendRegions';
import { matchTemplateVariables } from '@owlat/shared/templateVariables';
import { internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import type { ActionCtx } from '../_generated/server';
import {
	UNSUBSCRIBE_LINK_VARIABLE,
	variablesWithoutFallback,
} from '../delivery/sendComposition/personalization';
import type { SendTemplate } from '../delivery/sendComposition/types';
import type { ContactPropertyValue } from '../lib/validators/contacts';

/**
 * Names a send fills itself. A property with the same key is never read, so it
 * can neither replace the contact's address nor its unsubscribe link.
 */
const BUILT_IN_NAMES: ReadonlySet<string> = new Set([
	...CONTACT_CONDITION_VARIABLES,
	UNSUBSCRIBE_LINK_VARIABLE,
]);

/**
 * Values one query reads. A value holds up to 10,000 characters, so this many
 * stay under Convex's 16 MiB read limit even in a script of three bytes each.
 */
const VALUE_READS_PER_QUERY = 500;

/** Every name the email's subject, html and text use, except the built-in ones. */
function customNames(
	template: SendTemplate,
	namesIn: (content: string, syntax: { html?: boolean }) => string[]
): string[] {
	const names = new Set([
		...namesIn(template.subject, {}),
		...namesIn(template.htmlContent, { html: true }),
		...namesIn(template.plainTextContent ?? '', {}),
	]);
	return [...names].filter((name) => !BUILT_IN_NAMES.has(name));
}

/**
 * The property values `template` uses, per contact. A contact without any is
 * not in the map.
 */
export async function loadPropertyValues(
	ctx: Pick<ActionCtx, 'runQuery'>,
	template: SendTemplate,
	contactIds: readonly Id<'contacts'>[]
): Promise<ReadonlyMap<Id<'contacts'>, ContactPropertyValue[]>> {
	const byContact = new Map<Id<'contacts'>, ContactPropertyValue[]>();
	const names = customNames(template, (content, syntax) =>
		matchTemplateVariables(content, syntax).map((token) => token.name)
	);
	if (names.length === 0) return byContact;
	const properties = (await ctx.runQuery(internal.contacts.properties.listNamed, { names })).map(
		({ propertyId, key }) => ({ propertyId, key })
	);
	if (properties.length === 0) return byContact;

	const perQuery = Math.max(1, Math.floor(VALUE_READS_PER_QUERY / properties.length));
	for (let i = 0; i < contactIds.length; i += perQuery) {
		const page = await ctx.runQuery(internal.contacts.propertyValues.valuesOfContacts, {
			contactIds: contactIds.slice(i, i + perQuery),
			properties,
		});
		for (const { contactId, values } of page) {
			if (values.length > 0) byContact.set(contactId, values);
		}
	}
	return byContact;
}

/**
 * What a test email shows for the properties it uses: their labels, as the
 * editor's preview does. One with a fallback shows the fallback.
 */
export async function loadPropertyPlaceholders(
	ctx: Pick<ActionCtx, 'runQuery'>,
	template: SendTemplate
): Promise<ContactPropertyValue[]> {
	const names = customNames(template, variablesWithoutFallback);
	if (names.length === 0) return [];
	const properties = await ctx.runQuery(internal.contacts.properties.listNamed, {
		names,
	});
	return properties.map(({ key, label }) => ({ key, value: label }));
}
