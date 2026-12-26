import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import {
	appLocaleValidator,
	formFieldValidator,
	jsonPrimitiveRecord,
} from '../lib/convexValidators';

/**
 * Form tables — embeddable signup-form endpoints + submission audit log.
 *
 * Spread into `defineSchema()` from schema.ts via `...formTables`.
 */
export const formTables = {
	// Form Endpoints - public signup forms for collecting email subscribers
	formEndpoints: defineTable({
		name: v.string(), // User-friendly name for the form
		// Which topic to subscribe contacts to
		topicId: v.optional(v.id('topics')),
		// Form fields configuration
		fields: v.array(formFieldValidator),
		// Optional redirect URL after successful submission
		redirectUrl: v.optional(v.string()),
		// Honeypot field name for spam prevention (if different from default "_hp_field")
		honeypotFieldName: v.optional(v.string()),
		// Whether the form endpoint is active
		isActive: v.boolean(),
		// Double opt-in: require email confirmation before subscribing
		doubleOptIn: v.optional(v.boolean()),
		// Stats — denormalized counters maintained by writers in
		// `forms/submission.ts`. The list/detail queries previously did
		// `collect()` + JS filter per form to compute these; reading the
		// counter avoids fanning out to `formSubmissions` per render.
		submissionCount: v.optional(v.number()),
		successfulSubmissionCount: v.optional(v.number()),
		// When the last confirmation mail that had to wait for the form's mail cap
		// is due (forms/confirmationQueue.ts). In the past once none is waiting;
		// absent while the cap was never reached.
		confirmationsDelayedUntil: v.optional(v.number()),
		// When the form was last turned off with confirmation mail waiting. Mail
		// queued up to then is never sent, also after the form is back on.
		confirmationsDroppedAt: v.optional(v.number()),
		// When the form was last turned off, with or without mail of its own
		// waiting: its signups may wait for a mail that another form queued.
		turnedOffAt: v.optional(v.number()),
		// Timestamps
		createdAt: v.number(),
		updatedAt: v.number(),
	}).index('by_active', ['isActive']),

	// Form Submissions - tracks form submissions for analytics
	formSubmissions: defineTable({
		formEndpointId: v.id('formEndpoints'),
		// Contact that was created or updated (if any)
		contactId: v.optional(v.id('contacts')),
		// Submission data (submitted fields). Parsed form values arrive as
		// `Record<string, string>` from the form encoder.
		data: jsonPrimitiveRecord,
		// Whether the submission was successful
		status: v.union(
			v.literal('success'),
			v.literal('pending_confirmation'), // Awaiting double opt-in confirmation
			v.literal('duplicate'), // Contact already existed
			v.literal('spam'), // Honeypot triggered
			v.literal('invalid') // Validation failed
		),
		// IP address (for rate limiting / spam detection)
		ipAddress: v.optional(v.string()),
		// User agent
		userAgent: v.optional(v.string()),
		// Error message if status is invalid
		errorMessage: v.optional(v.string()),
		// Double opt-in confirmation token (for pending_confirmation status)
		confirmationToken: v.optional(v.string()),
		// When the confirmation email was sent, or is due while it waits for the
		// form's mail cap
		confirmationEmailSentAt: v.optional(v.number()),
		// The language its confirmation mail is written in, also when it is sent
		// again (contacts/confirmationEmailQueries.ts)
		locale: v.optional(appLocaleValidator),
		// When the user confirmed their subscription
		confirmedAt: v.optional(v.number()),
		// Timestamp
		submittedAt: v.number(),
	})
		.index('by_form_endpoint', ['formEndpointId'])
		.index('by_contact', ['contactId'])
		.index('by_status', ['status'])
		// One DOI token is shared by every signup made while the contact was
		// pending, so confirmation reads the token's pending rows as a range.
		.index('by_confirmation_token_and_status', ['confirmationToken', 'status'])
		// A carry page that finds the contact confirmed reads back the token
		// that confirmation consumed from one of the rows it finalized
		// (forms/pendingConfirmations.ts), without scanning the contact's
		// history.
		.index('by_contact_and_status_and_confirmed_at', ['contactId', 'status', 'confirmedAt']),
};
