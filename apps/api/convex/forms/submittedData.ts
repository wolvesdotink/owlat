/**
 * What a form signup's posted data says about the person: the contact fields it
 * fills and the language it was made in. The keys come from outside, so nothing
 * here trusts a value.
 */

import { shippedLocaleOf, type AppLocale } from '@owlat/shared/appLocales';
import type { Doc } from '../_generated/dataModel';

export function extractContactFields(submissionData: Record<string, string>): {
	firstName?: string;
	lastName?: string;
} {
	const firstName = (submissionData['firstName'] || submissionData['first_name'] || '').trim();
	const lastName = (submissionData['lastName'] || submissionData['last_name'] || '').trim();
	const fields: { firstName?: string; lastName?: string } = {};
	if (firstName) fields.firstName = firstName;
	if (lastName) fields.lastName = lastName;
	return fields;
}

/**
 * The hidden field a page names its language in. Like the honeypot it is not a
 * configured field; the underscore keeps it apart from one named `language`,
 * which a visitor fills in.
 */
const PAGE_LANGUAGE_FIELD = '_language';

/** The language a signup was made in: the page's, else the contact's, else the browser's. */
export function signupLocale(
	submissionData: Record<string, string>,
	contact: Doc<'contacts'> | null,
	browserLocale: AppLocale | undefined
): AppLocale | undefined {
	return (
		shippedLocaleOf(submissionData[PAGE_LANGUAGE_FIELD]) ??
		shippedLocaleOf(contact?.language) ??
		browserLocale
	);
}
