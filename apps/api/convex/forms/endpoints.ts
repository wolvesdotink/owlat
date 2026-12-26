import { v } from 'convex/values';
import { internalQuery, type MutationCtx, type QueryCtx } from '../_generated/server';
import { publicQuery, publicMutation } from '../lib/authedFunctions';
import { formsQuery, formsMutation } from './_helpers';
import { internalMutation } from '../lib/writeFence';
import { internal } from '../_generated/api';

/** Per-batch cap for the scheduled form-submission cascade delete. */
const FORM_SUBMISSION_DELETE_BATCH = 256;
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { validateStringLength, STRING_LIMITS } from '../lib/inputGuards';
import { getOrThrow, throwRateLimited, throwInvalidInput } from '../_utils/errors';
import { rateLimiter } from '../lib/rateLimiter';
import { isFeatureEnabled } from '../lib/featureFlags';
import { spendPublicTokenFailure } from '../lib/publicRateLimit';
import { capabilityKey, MAX_TOKEN_LENGTH } from '../lib/publicTokenPolicy';
import { formFieldValidator } from '../lib/convexValidators';
import { dropWaitingConfirmations, wasConfirmationDropped } from './confirmationQueue';
import type { TransitionOutcome as DoiTransitionOutcome } from '../contacts/doiLifecycle';
import { findContactByConfirmationToken, isFormTokenDisabled } from '../contacts/doiLifecycle';

// Field configuration type
export interface FormField {
	key: string;
	label: string;
	type: 'email' | 'text' | 'checkbox';
	required: boolean;
}

/**
 * Every form must keep an email-type field. Without one, submission.ts can
 * never resolve a recipient address and rejects every public POST with
 * 'Email is required' — a silently dead form. Enforce the invariant on the
 * server so it holds even when fields arrive outside the dashboard UI (SDK,
 * direct Convex client). Mirrors the same guard in useFormSettings.ts.
 */
function assertHasEmailField(fields: FormField[]): void {
	if (!fields.some((f) => f.type === 'email')) {
		throwInvalidInput('A form needs at least one email field');
	}
}

/**
 * List all form endpoints for an organization. Owner/admin only, like the form
 * mutations: this is the admin forms page's management view (the honeypot
 * field name included), and no other surface reads it.
 */
export const listByTeam = formsQuery({
	args: {},
	handler: async (ctx, _args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can view forms'
		);
		const forms = await ctx.db.query('formEndpoints').collect(); // bounded: small per-org list

		return forms.map((form) => ({
			...form,
			totalSubmissions: form.submissionCount ?? 0,
			successfulSubmissions: form.successfulSubmissionCount ?? 0,
		}));
	},
});

/**
 * Create a new form endpoint
 */
export const create = formsMutation({
	args: {
		name: v.string(),
		topicId: v.optional(v.id('topics')),
		fields: v.optional(v.array(formFieldValidator)),
		redirectUrl: v.optional(v.string()),
		honeypotFieldName: v.optional(v.string()),
		doubleOptIn: v.optional(v.boolean()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage forms'
		);
		// Validate input lengths
		validateStringLength(args.name, STRING_LIMITS.NAME, 'Name');
		if (args.redirectUrl) validateStringLength(args.redirectUrl, STRING_LIMITS.URL, 'Redirect URL');
		// Explicit fields must include the email field; the unset path falls
		// back to the email-only default below, which trivially satisfies it.
		if (args.fields) assertHasEmailField(args.fields);

		const now = Date.now();

		// Default fields if not provided
		const defaultFields: FormField[] = [
			{ key: 'email', label: 'Email', type: 'email', required: true },
		];

		const formId = await ctx.db.insert('formEndpoints', {
			name: args.name,
			topicId: args.topicId,
			fields: args.fields || defaultFields,
			redirectUrl: args.redirectUrl,
			honeypotFieldName: args.honeypotFieldName,
			isActive: true,
			doubleOptIn: args.doubleOptIn,
			submissionCount: 0,
			createdAt: now,
			updatedAt: now,
		});

		return formId;
	},
});

/**
 * Update a form endpoint
 */
export const update = formsMutation({
	args: {
		formEndpointId: v.id('formEndpoints'),
		name: v.optional(v.string()),
		// Omitted leaves the field as it is. null removes the topic, and an empty
		// redirect URL or honeypot name removes that setting.
		topicId: v.optional(v.union(v.id('topics'), v.null())),
		fields: v.optional(v.array(formFieldValidator)),
		redirectUrl: v.optional(v.string()),
		honeypotFieldName: v.optional(v.string()),
		isActive: v.optional(v.boolean()),
		doubleOptIn: v.optional(v.boolean()),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage forms'
		);
		// Validate input lengths
		if (args.name) validateStringLength(args.name, STRING_LIMITS.NAME, 'Name');
		if (args.redirectUrl) validateStringLength(args.redirectUrl, STRING_LIMITS.URL, 'Redirect URL');
		// A fields update may not drop the email field — otherwise the form
		// goes silently dead (every submission fails 'Email is required').
		if (args.fields !== undefined) assertHasEmailField(args.fields);

		const { formEndpointId, ...updates } = args;

		const form = await getOrThrow(ctx, formEndpointId, 'Form endpoint');

		// Build update object with only provided fields
		const updateData: Record<string, unknown> = {
			updatedAt: Date.now(),
		};

		if (updates.name !== undefined) updateData['name'] = updates.name;
		// Patching a field to undefined removes it.
		if (updates.topicId !== undefined) updateData['topicId'] = updates.topicId ?? undefined;
		if (updates.fields !== undefined) updateData['fields'] = updates.fields;
		if (updates.redirectUrl !== undefined)
			updateData['redirectUrl'] = updates.redirectUrl || undefined;
		if (updates.honeypotFieldName !== undefined)
			updateData['honeypotFieldName'] = updates.honeypotFieldName || undefined;
		if (updates.isActive !== undefined) updateData['isActive'] = updates.isActive;
		if (updates.doubleOptIn !== undefined) updateData['doubleOptIn'] = updates.doubleOptIn;

		if (form.isActive && updates.isActive === false) updateData['turnedOffAt'] = Date.now();

		await ctx.db.patch(formEndpointId, updateData);
		if (updates.isActive === false) await dropWaitingConfirmations(ctx, form, Date.now());

		return formEndpointId;
	},
});

/**
 * Delete a form endpoint and all its submissions
 */
export const remove = formsMutation({
	args: {
		formEndpointId: v.id('formEndpoints'),
	},
	handler: async (ctx, args, session) => {
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can manage forms'
		);
		await getOrThrow(ctx, args.formEndpointId, 'Form endpoint');

		// Deactivate immediately (stops new submissions), then drain the unbounded
		// submission history in scheduled batches before deleting the endpoint —
		// instead of collecting + deleting an entire form's lifetime of submissions
		// (one row per public POST, incl. spam) in one mutation, which exceeded the
		// per-transaction read/write budget on a busy form and made it undeletable.
		await ctx.db.patch(args.formEndpointId, { isActive: false, updatedAt: Date.now() });
		await ctx.scheduler.runAfter(0, internal.forms.endpoints.drainAndDeleteForm, {
			formEndpointId: args.formEndpointId,
		});
	},
});

/**
 * Scheduled cascade: delete one bounded page of a form's submissions per
 * invocation, rescheduling until drained, then delete the endpoint row. Reuses
 * the batched-continuation shape of workspaces/deletion/steps/formSubmissions.
 */
export const drainAndDeleteForm = internalMutation({
	args: { formEndpointId: v.id('formEndpoints') },
	handler: async (ctx, args) => {
		const batch = await ctx.db
			.query('formSubmissions')
			.withIndex('by_form_endpoint', (q) => q.eq('formEndpointId', args.formEndpointId))
			.take(FORM_SUBMISSION_DELETE_BATCH);

		for (const submission of batch) {
			await ctx.db.delete(submission._id);
		}

		if (batch.length === FORM_SUBMISSION_DELETE_BATCH) {
			await ctx.scheduler.runAfter(0, internal.forms.endpoints.drainAndDeleteForm, {
				formEndpointId: args.formEndpointId,
			});
		} else {
			// Get-before-delete: a concurrent double-remove schedules two drain
			// chains; the second reaching this branch would otherwise delete an
			// already-deleted endpoint and throw from the scheduled function.
			const endpoint = await ctx.db.get(args.formEndpointId);
			if (endpoint) await ctx.db.delete(args.formEndpointId);
		}
	},
});

/**
 * Get recent submissions for a form endpoint
 */
export const getSubmissions = formsQuery({
	args: {
		formEndpointId: v.id('formEndpoints'),
		limit: v.optional(v.number()),
	},
	handler: async (ctx, args, session) => {
		// Submissions hold what visitors typed, with their IP and user agent;
		// reading them is part of managing forms.
		requirePermission(
			hasPermission(session.role, 'organization:manage'),
			'Only owners and admins can view form submissions'
		);
		const form = await ctx.db.get(args.formEndpointId);
		if (!form) return [];

		const limit = args.limit || 50;

		const submissions = await ctx.db
			.query('formSubmissions')
			.withIndex('by_form_endpoint', (q) => q.eq('formEndpointId', args.formEndpointId))
			.order('desc')
			.take(limit);

		// Omit the DOI confirmationToken — it is a capability that confirms the
		// subscription; the member-facing submission list must not expose it.
		// A mail that was dropped while it waited has no send time to show.
		return submissions.map(({ confirmationToken: _confirmationToken, ...rest }) =>
			wasConfirmationDropped(form, rest) ? { ...rest, confirmationEmailSentAt: undefined } : rest
		);
	},
});

/**
 * Get form submission by confirmation token
 */
// public: DOI confirmation landing page — token is the capability, no session
// authz: the confirmation token IS the capability; there is no session on a DOI landing page.
export const getByConfirmationToken = publicQuery({
	args: {
		token: v.string(),
	},
	handler: async (ctx, args) => {
		// The same length rule as every public token route
		// (lib/publicTokenPolicy.ts). A query writes nothing, so a lookup of an
		// invented token leaves no state behind.
		if (args.token.length > MAX_TOKEN_LENGTH) return null;
		// A form-minted token follows the `forms` flag, like the submit endpoint.
		if (await isFormTokenDisabled(ctx, args.token)) return null;

		// Several signups can share one token. A still-pending row sorts first
		// on the status key (only pending and confirmed rows carry a token), so
		// the page offers the confirm step until the token is spent.
		const submission = await ctx.db
			.query('formSubmissions')
			.withIndex('by_confirmation_token_and_status', (q) => q.eq('confirmationToken', args.token))
			.first();

		if (!submission) {
			// No form submission for this token. The same /confirm?token= link is
			// also sent for contact-level DOI added via the public API or any other
			// non-form path, which mints the contact's doiConfirmationToken but
			// writes no formSubmissions row. Fall back to that so those links resolve.
			const contact = await findContactByConfirmationToken(ctx, args.token);
			if (!contact) return null;
			if (contact.doiTokenExpiresAt && contact.doiTokenExpiresAt < Date.now()) return null;
			const settings = await ctx.db.query('instanceSettings').first();
			return {
				_id: contact._id,
				formEndpointId: null,
				contactId: contact._id,
				status: contact.doiStatus === 'confirmed' ? 'success' : 'pending_confirmation',
				email: contact.email ?? '',
				organizationName: settings?.defaultFromName ?? 'Unknown',
				topicId: null,
				confirmedAt: contact.doiConfirmedAt,
			};
		}

		// Get the form endpoint to get topic info
		const form = await ctx.db.get(submission.formEndpointId);
		if (!form) {
			return null;
		}

		// Parity with the contact-fallback branch above: a still-pending
		// submission whose DOI token has lapsed, or that no contact holds any
		// more (a global opt-out withdrew it), resolves to null — confirming it
		// would fail. A token a resend or later signup replaced has no pending
		// rows of its contact left: the replacement carried them to the new
		// token. Only the pending state checks — confirmed submissions have had
		// their token cleared from the contact, so re-checking it there would
		// break the already-confirmed landing page.
		if (submission.status === 'pending_confirmation') {
			const contact = await findContactByConfirmationToken(ctx, args.token);
			if (!contact) return null;
			if (contact.doiTokenExpiresAt && contact.doiTokenExpiresAt < Date.now()) {
				return null;
			}
		}

		// Get the instance name
		const instanceSettings = await ctx.db.query('instanceSettings').first();
		const instanceName = instanceSettings?.defaultFromName ?? 'Unknown';

		// Get email from submission data
		const data = submission.data as Record<string, unknown> | undefined;
		const email = (data?.['email'] as string) || '';

		return {
			_id: submission._id,
			formEndpointId: submission.formEndpointId,
			contactId: submission.contactId,
			status: submission.status,
			email,
			organizationName: instanceName,
			topicId: form.topicId,
			confirmedAt: submission.confirmedAt,
		};
	},
});

/**
 * Confirm a form submission (double opt-in).
 *
 * The form submission's `confirmationToken` is
 * the same string as the contact's `doiConfirmationToken`, and one token is
 * shared by every signup made while the contact was pending. Each module
 * owns its own table — this handler chains the two:
 *   1. **DOI lifecycle (module)** checks the token's identity and expiry,
 *      patches the contact + fires the `fire_topic_subscribed_triggers` and
 *      `contact_activity_topic_confirmed` effects.
 *   2. **Form submission (module)** patches every form submission that
 *      waited on the token to `success` via `markConfirmedByToken`.
 *
 * Contact-level DOI added through any non-form path mints the same kind of
 * token with no form row, and confirms through step 1 alone.
 *
 * Idempotent — the contact forgets a token once it is spent, but the form
 * rows it finalized remember it, so a second click returns
 * `{ success: true, alreadyConfirmed: true }` without erroring.
 */
type ConfirmSubmissionResult =
	| { success: true; alreadyConfirmed: boolean }
	| { success: false; error: string };

/** The failure shard confirmations made over the client API spend. */
const CLIENT_FAILURE_SHARD = 'client';

function throwConfirmRateLimited(retryAfter: number | undefined): never {
	return throwRateLimited('Too many confirmation attempts. Please try again shortly.', retryAfter);
}

/**
 * Whether any contact or form submission holds `token`: the tokens the confirm
 * below can act on, including a spent one whose rows remember it.
 */
async function isKnownConfirmationToken(ctx: QueryCtx | MutationCtx, token: string) {
	if (token.length > MAX_TOKEN_LENGTH) return false;
	if (await findContactByConfirmationToken(ctx, token)) return true;
	const submission = await ctx.db
		.query('formSubmissions')
		.withIndex('by_confirmation_token_and_status', (q) => q.eq('confirmationToken', token))
		.first();
	return submission !== null;
}

/**
 * The public form submit route's verification step (forms/apiHttp.ts): the
 * form a `/forms/<id>` request names, checked before the request is charged to
 * that form's bucket. A malformed id is `form_not_found` here rather than an
 * argument-validator throw in `submission.submit`.
 */
export const resolveSubmitTarget = internalQuery({
	args: { formEndpointId: v.string() },
	handler: async (ctx, args) => {
		if (!(await isFeatureEnabled(ctx, 'forms'))) {
			return { ok: false as const, reason: 'feature_disabled' as const };
		}
		const id = ctx.db.normalizeId('formEndpoints', args.formEndpointId);
		const form = id ? await ctx.db.get(id) : null;
		if (!id || !form) return { ok: false as const, reason: 'form_not_found' as const };
		if (!form.isActive) return { ok: false as const, reason: 'form_inactive' as const };
		return { ok: true as const, formEndpointId: id };
	},
});

// public: double-opt-in confirmation via secret token — followed from an email link, no session
export const confirmSubmission = publicMutation({
	args: {
		token: v.string(),
	},
	handler: async (ctx, args): Promise<ConfirmSubmissionResult> => {
		// Reachable directly on the Convex client API, beside the HTTP
		// /confirm/doi route, so it follows the same policy
		// (lib/publicTokenPolicy.ts): a token is verified before it gets a bucket
		// of its own, and an unknown one only spends the bounded failure budget.
		// There is no client address here, so the failure shard is fixed.
		if (!(await isKnownConfirmationToken(ctx, args.token))) {
			const failure = await spendPublicTokenFailure(ctx, CLIENT_FAILURE_SHARD);
			if (!failure.ok) throwConfirmRateLimited(failure.retryAfter);
			return { success: false, error: 'invalid_token' };
		}
		const { ok, retryAfter } = await rateLimiter.limit(ctx, 'doiConfirmation', {
			key: capabilityKey('client', args.token),
		});
		if (!ok) throwConfirmRateLimited(retryAfter);

		// A form-minted token follows the `forms` flag, like the submit endpoint.
		// Refused here rather than falling through to the contact-level confirm.
		if (await isFormTokenDisabled(ctx, args.token)) {
			return { success: false, error: 'invalid_token' };
		}

		// Step 1: confirm DOI on the contact. The lifecycle module owns the
		// contact-side patch, the trigger fanout, the topic_confirmed activity
		// rows, and the token-expiry check. The rows below are stamped with the
		// same time, which is how a carry still paging finds the token this
		// confirmation consumed (forms/pendingConfirmations.ts).
		const at = Date.now();
		const doiOutcome: DoiTransitionOutcome = await ctx.runMutation(
			internal.contacts.doiLifecycle.transitionByConfirmationToken,
			{ token: args.token, input: { to: 'confirmed', at } }
		);

		if (!doiOutcome.ok) {
			if (doiOutcome.reason === 'token_expired') {
				return { success: false, error: 'token_expired' };
			}
			// No contact holds the token. Either it was spent already — the rows
			// it finalized remember it, so this is a repeat click — or it never
			// existed, or its contact no longer holds it (a global opt-out
			// withdrew it, or a resend or later signup replaced it and carried
			// its pending rows to the new token).
			const confirmed = await ctx.db
				.query('formSubmissions')
				.withIndex('by_confirmation_token_and_status', (q) =>
					q.eq('confirmationToken', args.token).eq('status', 'success')
				)
				.first();
			if (confirmed) return { success: true, alreadyConfirmed: true };
			return { success: false, error: 'invalid_token' };
		}

		// Step 2: finalize every form submission that waited on this token.
		// `no_submission_for_token` is the contact-level DOI case; the other
		// soft outcomes are a race with another confirmation of the same token.
		await ctx.runMutation(internal.forms.submission.markConfirmedByToken, {
			token: args.token,
			contactId: doiOutcome.contactId,
			at,
		});

		return { success: true, alreadyConfirmed: doiOutcome.applied === 'recorded' };
	},
});
