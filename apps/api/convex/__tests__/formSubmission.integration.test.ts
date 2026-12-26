/**
 * Integration tests for Form submission (module).
 *
 * Covers the two entry points (submit / markConfirmedByToken), the
 * five action classifications, and the drift-bug closures — especially the
 * existing-contact-joins-new-topic regression that the pre-deepening
 * path silently dropped.
 *
 * Pure unit tests for the `classifyAction` and `validateFields` helpers
 * live at the top.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import schema from '../schema';
import { internal } from '../_generated/api';
import type { MutationCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { classifyAction, validateFields } from '../forms/submission';
import { resolveContact, type ResolveSignal } from '../contacts/resolution';
import { expectScheduledFailure } from './helpers/scheduledFailures';

// No MTA runs under test, so the confirmation email's send fails when its
// job fires, often after the test that scheduled it. These tests are not about
// the email itself.
beforeEach(() => {
	expectScheduledFailure('contacts/confirmationEmail:sendConfirmationEmail');
});

vi.mock('../lib/contactCountHelpers', async () => {
	const actual = await vi.importActual('../lib/contactCountHelpers');
	return {
		...actual,
		incrementContactCount: vi.fn().mockResolvedValue(undefined),
		decrementContactCount: vi.fn().mockResolvedValue(undefined),
		getCachedContactCount: vi.fn().mockResolvedValue(0),
		reconcileContactCount: vi.fn().mockResolvedValue(undefined),
	};
});

const allModules = import.meta.glob('../**/*.*s');
const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			!path.includes('sesActions') &&
			!path.includes('agentSecurity') &&
			!path.includes('agentContext') &&
			!path.includes('agentClassifier') &&
			!path.includes('agentDrafter') &&
			!path.includes('agentRouter') &&
			!path.includes('agent/walker') &&
			!path.includes('agent/steps/index') &&
			!path.includes('agent/steps/shared') &&
			!path.includes('agent/steps/classify') &&
			!path.includes('agent/steps/draft') &&
			!path.includes('knowledgeExtraction') &&
			!path.includes('files/processing') &&
			!path.includes('visualizationAgent') &&
			!path.includes('llmProvider')
	)
);

async function resolveThroughModule(t: TestConvex<typeof schema>, signal: ResolveSignal) {
	return t.run((ctx) => resolveContact(ctx, signal));
}

// ─── Pure unit tests ────────────────────────────────────────────────────────

describe('classifyAction (pure)', () => {
	it("created + no topic → 'success'", () => {
		expect(classifyAction('created', undefined)).toBe('success');
	});

	it("matched + no topic → 'duplicate'", () => {
		expect(classifyAction('matched', undefined)).toBe('duplicate');
	});

	it("updated + no topic → 'duplicate'", () => {
		expect(classifyAction('updated', undefined)).toBe('duplicate');
	});

	it("topic expected but subscribe failed → 'invalid' (not 'success')", () => {
		// subscribeResult is undefined on a failed subscribe; topicExpected
		// distinguishes that from the no-topic path so a failed signup is not
		// recorded as a successful submission.
		expect(classifyAction('created', undefined, true)).toBe('invalid');
		expect(classifyAction('matched', undefined, true)).toBe('invalid');
	});

	it("created + subscribe 'subscribed' → 'success'", () => {
		expect(
			classifyAction('created', {
				ok: true,
				action: 'subscribed',
				membershipId: 'fake' as Id<'contactTopics'>,
			})
		).toBe('success');
	});

	it("created + subscribe 'pending_doi' → 'pending_confirmation'", () => {
		expect(
			classifyAction('created', {
				ok: true,
				action: 'pending_doi',
				membershipId: 'fake' as Id<'contactTopics'>,
				doiToken: 'tok',
			})
		).toBe('pending_confirmation');
	});

	it("matched + subscribe 'already_member' → 'duplicate'", () => {
		expect(
			classifyAction('matched', {
				ok: true,
				action: 'already_member',
				membershipId: 'fake' as Id<'contactTopics'>,
			})
		).toBe('duplicate');
	});

	it("matched + subscribe 'subscribed' → 'success' (existing contact joins new topic)", () => {
		// The regression bug: pre-deepening this case wrote `duplicate` and
		// silently dropped the membership. Under the module, an existing
		// contact joining a new topic classifies as `success`.
		expect(
			classifyAction('matched', {
				ok: true,
				action: 'subscribed',
				membershipId: 'fake' as Id<'contactTopics'>,
			})
		).toBe('success');
	});

	it("matched + subscribe 'pending_doi' → 'pending_confirmation'", () => {
		expect(
			classifyAction('matched', {
				ok: true,
				action: 'pending_doi',
				membershipId: 'fake' as Id<'contactTopics'>,
				doiToken: 'tok',
			})
		).toBe('pending_confirmation');
	});
});

describe('validateFields (pure)', () => {
	const emailField = {
		key: 'email',
		label: 'Email',
		type: 'email' as const,
		required: true,
	};

	it('extracts a valid email lowercased and trimmed', () => {
		const result = validateFields([emailField], { email: '  USER@Example.COM  ' });
		expect(result.email).toBe('user@example.com');
		expect(result.errors).toEqual([]);
	});

	it('reports an error when email format is invalid', () => {
		const result = validateFields([emailField], { email: 'not-an-email' });
		expect(result.email).toBeNull();
		expect(result.errors).toContain('Email must be a valid email address');
	});

	it('reports an error for required non-email field that is empty', () => {
		const result = validateFields(
			[emailField, { key: 'name', label: 'Name', type: 'text', required: true }],
			{ email: 'user@example.com', name: '' }
		);
		expect(result.errors).toContain('Name is required');
	});

	it('falls back to "Email is required" if no email field accepted a value', () => {
		const result = validateFields([{ key: 'name', label: 'Name', type: 'text', required: true }], {
			name: 'Ada',
		});
		expect(result.email).toBeNull();
		expect(result.errors).toContain('Email is required');
	});
});

// ─── Integration test helpers ───────────────────────────────────────────────

async function createTopic(
	t: TestConvex<typeof schema>,
	requireDoubleOptIn: boolean,
	name = 'Newsletter'
): Promise<Id<'topics'>> {
	return await t.run(async (ctx) => {
		return await ctx.db.insert('topics', {
			name,
			requireDoubleOptIn,
			createdAt: Date.now(),
		});
	});
}

async function createForm(
	t: TestConvex<typeof schema>,
	args: {
		topicId?: Id<'topics'>;
		honeypotFieldName?: string;
		isActive?: boolean;
		redirectUrl?: string;
		doubleOptIn?: boolean;
		fields?: Array<{
			key: string;
			label: string;
			type: 'email' | 'text' | 'checkbox';
			required: boolean;
		}>;
	} = {}
): Promise<Id<'formEndpoints'>> {
	return await t.run(async (ctx) => {
		return await ctx.db.insert('formEndpoints', {
			name: 'Test form',
			topicId: args.topicId,
			fields: args.fields ?? [
				{
					key: 'email',
					label: 'Email',
					type: 'email' as const,
					required: true,
				},
			],
			honeypotFieldName: args.honeypotFieldName,
			isActive: args.isActive ?? true,
			redirectUrl: args.redirectUrl,
			doubleOptIn: args.doubleOptIn,
			submissionCount: 0,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		});
	});
}

async function getSubmission(t: TestConvex<typeof schema>, submissionId: Id<'formSubmissions'>) {
	return await t.run(async (ctx) => await ctx.db.get(submissionId));
}

async function getMembership(
	t: TestConvex<typeof schema>,
	contactId: Id<'contacts'>,
	topicId: Id<'topics'>
) {
	return await t.run(async (ctx) => {
		return await ctx.db
			.query('contactTopics')
			.withIndex('by_contact_and_topic', (q) => q.eq('contactId', contactId).eq('topicId', topicId))
			.first();
	});
}

async function getContactByEmail(t: TestConvex<typeof schema>, email: string) {
	return await t.run(async (ctx) => {
		return await ctx.db
			.query('contacts')
			.withIndex('by_email', (q) => q.eq('email', email))
			.first();
	});
}

// ─── submit ─────────────────────────────────────────────────────────────────

describe('submission.submit', () => {
	it("writes 'spam' and skips contact resolution when honeypot is set", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t, {
			honeypotFieldName: 'website',
		});

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'user@example.com', website: 'spam' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('spam');
			expect(outcome.contactId).toBeUndefined();

			const submission = await getSubmission(t, outcome.submissionId);
			expect(submission?.status).toBe('spam');
			expect(submission?.contactId).toBeUndefined();
		}

		// No contact was created.
		expect(await getContactByEmail(t, 'user@example.com')).toBeNull();
	});

	it("writes 'invalid' when required email is missing", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: {},
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('invalid');
			expect(outcome.errorMessage).toContain('Email is required');
			expect(outcome.contactId).toBeUndefined();
		}

		expect(await getContactByEmail(t, '')).toBeNull();
	});

	it("writes 'invalid' when the email format is bad", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'not-an-email' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('invalid');
			const submission = await getSubmission(t, outcome.submissionId);
			expect(submission?.errorMessage).toContain('valid email');
		}
	});

	it("writes 'success' for a new contact when the form has no topic", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'new@example.com' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('success');
			expect(outcome.contactId).toBeDefined();
		}

		const contact = await getContactByEmail(t, 'new@example.com');
		expect(contact).not.toBeNull();
		expect(contact?.source).toBe('form');
	});

	it("writes 'duplicate' when an existing contact submits a form with no topic", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		// Seed an existing contact via the resolution module.
		await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'returning@example.com',
			source: 'api',
			mode: 'upsert',
		});

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'returning@example.com' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('duplicate');
			expect(outcome.contactId).toBeDefined();
		}
	});

	it("writes 'success' + membership when a new contact joins a non-DOI topic", async () => {
		const t = convexTest(schema, modules);
		const topicId = await createTopic(t, false);
		const formEndpointId = await createForm(t, { topicId });

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'subscriber@example.com', firstName: 'Ada' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('success');
			expect(outcome.contactId).toBeDefined();

			const membership = await getMembership(t, outcome.contactId!, topicId);
			expect(membership).not.toBeNull();
		}

		const contact = await getContactByEmail(t, 'subscriber@example.com');
		expect(contact?.firstName).toBe('Ada');
	});

	it.each([
		['de', 'de'],
		[' de-AT ', 'de'],
		['PT_br', 'pt'],
		['fr', 'fr'],
		['', undefined],
		['german', undefined],
		['d', undefined],
		['de; drop', undefined],
	])('gives a new contact the language of the page: %j → %j', async (pageLanguage, language) => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'reader@example.com', _language: pageLanguage },
		});

		const contact = await getContactByEmail(t, 'reader@example.com');
		expect(contact).not.toBeNull();
		expect(contact?.language).toBe(language);
	});

	it("does not store the browser's language", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'reader@example.com' },
			browserLocale: 'de',
		});

		const contact = await getContactByEmail(t, 'reader@example.com');
		expect(contact).not.toBeNull();
		expect(contact?.language).toBeUndefined();
	});

	it('leaves the language of an existing contact alone', async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);
		await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'returning@example.com',
			source: 'api',
			mode: 'upsert',
			contactFields: { language: 'en' },
		});

		await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'returning@example.com', _language: 'de' },
		});

		expect((await getContactByEmail(t, 'returning@example.com'))?.language).toBe('en');
	});

	it("writes 'pending_confirmation' + records the DOI token for a DOI-required topic", async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const topicId = await createTopic(t, true);
		const formEndpointId = await createForm(t, { topicId });

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'doi@example.com' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('pending_confirmation');
			expect(outcome.confirmationRequired).toBe(true);

			const submission = await getSubmission(t, outcome.submissionId);
			expect(submission?.status).toBe('pending_confirmation');
			expect(submission?.confirmationToken).toBeDefined();
			expect(submission?.confirmationEmailSentAt).toBeDefined();

			// The submission's confirmationToken must equal the contact's
			// doiConfirmationToken (unified token namespace).
			const contact = await getContactByEmail(t, 'doi@example.com');
			expect(contact?.doiStatus).toBe('pending');
			expect(contact?.doiConfirmationToken).toBe(submission?.confirmationToken);
		}
	});

	it('REGRESSION: existing contact joining a new topic now actually gets added', async () => {
		// The pre-deepening form path skipped `subscribe` whenever the
		// contact already existed — writing `duplicate` and silently dropping
		// the membership. Under the Form submission module, an existing
		// contact submitting a form for a new topic ends up on the topic.
		const t = convexTest(schema, modules);
		const topicId = await createTopic(t, false);
		const formEndpointId = await createForm(t, { topicId });

		// Seed an existing contact NOT on the topic.
		const { contactId } = await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'returning@example.com',
			source: 'api',
			mode: 'upsert',
		});

		// Confirm no membership before submission.
		expect(await getMembership(t, contactId, topicId)).toBeNull();

		// Submit the form.
		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'returning@example.com' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			// The action is 'success' — the contact was added.
			expect(outcome.action).toBe('success');
			// Membership now exists.
			expect(await getMembership(t, contactId, topicId)).not.toBeNull();
		}
	});

	it("writes 'duplicate' when an existing contact is already a member of the topic", async () => {
		const t = convexTest(schema, modules);
		const topicId = await createTopic(t, false);
		const formEndpointId = await createForm(t, { topicId });

		// Seed contact + membership.
		const { contactId } = await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'member@example.com',
			source: 'api',
			mode: 'upsert',
		});
		await t.mutation(internal.topics.subscription.subscribe, {
			topicId,
			contactId,
			source: 'admin',
		});

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'member@example.com' },
		});

		expect(outcome.ok).toBe(true);
		if (outcome.ok) {
			expect(outcome.action).toBe('duplicate');
		}
	});

	it("returns 'form_not_found' for an unknown form id", async () => {
		const t = convexTest(schema, modules);

		const fakeFormId = await t.run(async (ctx) => {
			const id = await ctx.db.insert('formEndpoints', {
				name: 'temp',
				fields: [],
				isActive: true,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
			await ctx.db.delete(id);
			return id;
		});

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId: fakeFormId,
			submissionData: { email: 'user@example.com' },
		});

		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.reason).toBe('form_not_found');
		}
	});

	it("returns 'form_inactive' for an inactive form", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t, { isActive: false });

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'user@example.com' },
		});

		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.reason).toBe('form_inactive');
		}
	});

	it("returns 'feature_disabled' and writes nothing while the forms feature is off", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);
		await t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', {
				contactCount: 0,
				createdAt: Date.now(),
				featureFlags: { forms: false },
			});
		});

		const outcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'user@example.com' },
		});

		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.reason).toBe('feature_disabled');
		}
		await t.run(async (ctx) => {
			expect(await ctx.db.query('formSubmissions').collect()).toHaveLength(0);
		});
	});

	it('increments formEndpoints.submissionCount on every write', async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t);

		await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'a@example.com' },
		});
		await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'b@example.com' },
		});
		// spam path also increments.
		await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email: 'c@example.com', _hp_field: 'spam' },
		});

		const form = await t.run(async (ctx) => await ctx.db.get(formEndpointId));
		expect(form?.submissionCount).toBe(3);
	});
});

// ─── markConfirmedByToken ──────────────────────────────────────────────────

describe('submission.markConfirmedByToken', () => {
	async function submitPending(t: TestConvex<typeof schema>, email: string) {
		const topicId = await createTopic(t, true);
		const formEndpointId = await createForm(t, { topicId });
		const submitOutcome = await t.mutation(internal.forms.submission.submit, {
			formEndpointId,
			submissionData: { email },
		});
		if (!submitOutcome.ok) throw new Error('submit failed: ' + submitOutcome.reason);
		const submission = await getSubmission(t, submitOutcome.submissionId);
		const token = submission?.confirmationToken;
		if (!token || !submitOutcome.contactId) throw new Error('expected a pending row');
		return { submissionId: submitOutcome.submissionId, token, contactId: submitOutcome.contactId };
	}

	it('patches a pending_confirmation row to success', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const { submissionId, token, contactId } = await submitPending(t, 'confirm@example.com');

		const outcome = await t.mutation(internal.forms.submission.markConfirmedByToken, {
			token,
			contactId,
		});

		expect(outcome).toEqual({ ok: true, finalized: 1, continued: false });
		const after = await getSubmission(t, submissionId);
		expect(after?.status).toBe('success');
		expect(after?.confirmedAt).toBeDefined();
	});

	it("returns 'no_submission_for_token' for an unknown token", async () => {
		const t = convexTest(schema, modules);
		const { contactId } = await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'nobody@example.com',
			source: 'api',
			mode: 'upsert',
		});

		const outcome = await t.mutation(internal.forms.submission.markConfirmedByToken, {
			token: 'no-such-token',
			contactId,
		});

		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.reason).toBe('no_submission_for_token');
		}
	});

	it("returns 'already_confirmed' for an already-success row (idempotent)", async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const { token, contactId } = await submitPending(t, 'idem@example.com');

		// First confirm.
		const first = await t.mutation(internal.forms.submission.markConfirmedByToken, {
			token,
			contactId,
		});
		expect(first.ok).toBe(true);

		// Second confirm — idempotent.
		const second = await t.mutation(internal.forms.submission.markConfirmedByToken, {
			token,
			contactId,
		});
		expect(second.ok).toBe(false);
		if (!second.ok) {
			expect(second.reason).toBe('already_confirmed');
		}
	});

	it("returns 'invalid_state' for a non-pending row (e.g. spam)", async () => {
		const t = convexTest(schema, modules);
		const formEndpointId = await createForm(t, {
			honeypotFieldName: 'website',
		});
		const { contactId } = await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'spam@example.com',
			source: 'api',
			mode: 'upsert',
		});

		// Plant a spam row that somehow has a confirmationToken — schema permits it.
		const submissionId = await t.run(async (ctx) => {
			return await ctx.db.insert('formSubmissions', {
				formEndpointId,
				contactId,
				data: { email: 'spam@example.com' },
				status: 'spam' as const,
				confirmationToken: 'planted-token',
				submittedAt: Date.now(),
			});
		});

		const outcome = await t.mutation(internal.forms.submission.markConfirmedByToken, {
			token: 'planted-token',
			contactId,
		});

		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.reason).toBe('invalid_state');
		}
		expect((await getSubmission(t, submissionId))?.status).toBe('spam');
	});

	it('leaves a pending row that belongs to another contact untouched', async () => {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		const { submissionId, token } = await submitPending(t, 'owner@example.com');
		const { contactId: otherContactId } = await resolveThroughModule(t, {
			channel: 'email',
			identifier: 'other@example.com',
			source: 'api',
			mode: 'upsert',
		});

		const outcome = await t.mutation(internal.forms.submission.markConfirmedByToken, {
			token,
			contactId: otherContactId,
		});

		expect(outcome.ok).toBe(false);
		expect((await getSubmission(t, submissionId))?.status).toBe('pending_confirmation');
	});
});

// ─── The confirmation mail cap ──────────────────────────────────────────────

describe('confirmation mail cap per form', () => {
	/** What a quiet form may send at once before mail starts to wait. */
	const BURST = 100;
	const MINUTE = 60_000;
	const NOW = Date.UTC(2026, 0, 15, 12);

	beforeEach(() => {
		// Fake timers so no scheduled mail job fires by itself; `now` stands
		// still, so the bucket refills only when a test moves the clock.
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		vi.stubEnv('SITE_URL', 'https://app.example.com');
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	function setup() {
		const t = convexTest(schema, modules);
		rateLimiterTest.register(t);
		return t;
	}

	async function submitMany(
		t: TestConvex<typeof schema>,
		formEndpointId: Id<'formEndpoints'>,
		emails: string[]
	) {
		const outcomes = [];
		for (const email of emails) {
			outcomes.push(
				await t.mutation(internal.forms.submission.submit, {
					formEndpointId,
					submissionData: { email },
				})
			);
		}
		return outcomes;
	}

	const addresses = (count: number, prefix = 'visitor') =>
		Array.from({ length: count }, (_, i) => `${prefix}${i}@example.com`);

	/** Scheduled jobs of one function, oldest first. */
	async function jobs(t: TestConvex<typeof schema>, name: string) {
		return await t.run(async (ctx) =>
			(await ctx.db.system.query('_scheduled_functions').collect()).filter((job) =>
				job.name.includes(name)
			)
		);
	}

	it('accepts every signup of a peak but sends only the burst at once; the rest wait', async () => {
		const t = setup();
		const formId = await createForm(t, { topicId: await createTopic(t, true) });

		const outcomes = await submitMany(t, formId, addresses(BURST + 3));

		expect(outcomes.every((o) => o.ok && o.action === 'pending_confirmation')).toBe(true);
		expect(await jobs(t, 'sendConfirmationEmail')).toHaveLength(BURST);
		// One slot a minute, in signup order.
		const waiting = await jobs(t, 'sendDelayed');
		expect(waiting.map((job) => job.scheduledTime)).toEqual([
			NOW + MINUTE,
			NOW + 2 * MINUTE,
			NOW + 3 * MINUTE,
		]);

		const form = await t.run((ctx) => ctx.db.get(formId));
		expect(form?.confirmationsDelayedUntil).toBe(NOW + 3 * MINUTE);
		const last = outcomes[BURST + 2];
		if (!last?.ok) throw new Error('last signup was refused');
		expect((await getSubmission(t, last.submissionId))?.confirmationEmailSentAt).toBe(
			NOW + 3 * MINUTE
		);
	});

	it('caps a form without a topic too, and leaves other forms alone', async () => {
		const t = setup();
		const busy = await createForm(t, { doubleOptIn: true });
		const quiet = await createForm(t, { doubleOptIn: true });

		await submitMany(t, busy, addresses(BURST + 1));
		await submitMany(t, quiet, ['other@example.com']);

		expect(await jobs(t, 'sendDelayed')).toHaveLength(1);
		expect(await jobs(t, 'sendConfirmationEmail')).toHaveLength(BURST + 1);
		expect((await t.run((ctx) => ctx.db.get(quiet)))?.confirmationsDelayedUntil).toBeUndefined();
	});

	/** A form with one mail waiting: its job's arguments and its contact. */
	async function oneWaiting(t: TestConvex<typeof schema>) {
		const formId = await createForm(t, { doubleOptIn: true });
		await submitMany(t, formId, [...addresses(BURST), 'late@example.com']);
		const [job] = await jobs(t, 'sendDelayed');
		const contact = await getContactByEmail(t, 'late@example.com');
		if (!job || !contact) throw new Error('nothing is waiting');
		const args = job.args[0] as {
			formEndpointId: Id<'formEndpoints'>;
			contactId: Id<'contacts'>;
			token: string;
			siteUrl: string;
			queuedAt: number;
		};
		return { formId, contactId: contact._id, args };
	}

	it('sends a waiting mail when its slot comes', async () => {
		const t = setup();
		const { args } = await oneWaiting(t);

		vi.setSystemTime(NOW + MINUTE);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: true,
		});

		const [mail] = (await jobs(t, 'sendConfirmationEmail')).slice(-1);
		expect(mail?.args[0]).toMatchObject({
			email: 'late@example.com',
			confirmationToken: args.token,
		});
	});

	it('does not send a waiting mail whose link a resend replaced', async () => {
		const t = setup();
		const { args, contactId } = await oneWaiting(t);
		await t.run((ctx) => ctx.db.patch(contactId, { doiConfirmationToken: 'resent-token' }));

		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
		const contact = await t.run((ctx) => ctx.db.get(contactId));
		expect(contact?.doiConfirmationToken).toBe('resent-token');
	});

	it('mails a new link on the next signup after a waiting mail was dropped', async () => {
		const t = setup();
		const { formId, args, contactId } = await oneWaiting(t);
		// Turned off and on again before the slot came.
		await t.run((ctx) => ctx.db.patch(formId, { confirmationsDroppedAt: NOW }));

		vi.setSystemTime(NOW + 1_000);
		await submitMany(t, formId, ['late@example.com']);
		const contact = await t.run((ctx) => ctx.db.get(contactId));
		const token = contact?.doiConfirmationToken;
		expect(token).not.toBe(args.token);
		expect((await jobs(t, 'sendDelayed')).map((job) => job.args[0].token)).toEqual([
			args.token,
			token,
		]);
		// Confirming the new link finalizes both signups.
		const rows = await t.run((ctx) =>
			ctx.db
				.query('formSubmissions')
				.withIndex('by_contact', (q) => q.eq('contactId', contactId))
				.collect()
		);
		expect(rows.map((row) => row.confirmationToken)).toEqual([token, token]);

		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
		// A further signup shares the link that is now on its way.
		await submitMany(t, formId, ['late@example.com']);
		expect(await jobs(t, 'sendDelayed')).toHaveLength(2);
	});

	it('lapses the link of a dropped mail when its slot comes', async () => {
		const t = setup();
		const { formId, args, contactId } = await oneWaiting(t);
		await t.run((ctx) => ctx.db.patch(formId, { isActive: false }));

		vi.setSystemTime(NOW + MINUTE);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
		const contact = await t.run((ctx) => ctx.db.get(contactId));
		expect(contact?.doiStatus).toBe('pending');
		expect(contact?.doiTokenExpiresAt).toBeLessThan(NOW + MINUTE);
	});

	it.each([
		['turned off', (ctx, formId) => ctx.db.patch(formId, { isActive: false })],
		['deleted', (ctx, formId) => ctx.db.delete(formId)],
	] as Array<[string, (ctx: MutationCtx, formId: Id<'formEndpoints'>) => Promise<void>]>)(
		'still sends the mail another form waits for when its own form was %s',
		async (_, end) => {
			const t = setup();
			const { formId, args, contactId } = await oneWaiting(t);
			const other = await createForm(t, { doubleOptIn: true });
			const [shared] = await submitMany(t, other, ['late@example.com']);
			if (!shared?.ok) throw new Error('refused');
			// The second signup shares the waiting link instead of mailing its own.
			expect((await getSubmission(t, shared.submissionId))?.confirmationToken).toBe(args.token);
			await t.run((ctx) => end(ctx, formId));

			vi.setSystemTime(NOW + MINUTE);
			expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
				sent: true,
			});
			const contact = await t.run((ctx) => ctx.db.get(contactId));
			expect(contact?.doiTokenExpiresAt).toBeGreaterThan(NOW + MINUTE);
		}
	);

	it.each([
		['is turned off as well', { isActive: false }],
		['was turned off and on again', { turnedOffAt: NOW }],
	])('drops the shared mail once the other form %s', async (_, patch) => {
		const t = setup();
		const { formId, args } = await oneWaiting(t);
		const other = await createForm(t, { doubleOptIn: true });
		await submitMany(t, other, ['late@example.com']);
		await t.run(async (ctx) => {
			await ctx.db.delete(formId);
			await ctx.db.patch(other, patch);
		});

		vi.setSystemTime(NOW + MINUTE);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
	});

	it('drops the shared mail while the forms feature is off', async () => {
		const t = setup();
		const { formId, args, contactId } = await oneWaiting(t);
		const other = await createForm(t, { doubleOptIn: true });
		await submitMany(t, other, ['late@example.com']);
		await t.run(async (ctx) => {
			await ctx.db.delete(formId);
			await ctx.db.insert('instanceSettings', {
				featureFlags: { forms: false },
				createdAt: NOW,
			});
		});

		vi.setSystemTime(NOW + MINUTE);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
		const contact = await t.run((ctx) => ctx.db.get(contactId));
		expect(contact?.doiTokenExpiresAt).toBeLessThan(NOW + MINUTE);
	});

	it('drops a mail whose form was turned off and on again after its slot came', async () => {
		const t = setup();
		const { formId, args } = await oneWaiting(t);
		await t.run((ctx) => ctx.db.patch(formId, { turnedOffAt: NOW + MINUTE }));

		vi.setSystemTime(NOW + MINUTE);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
	});

	it('does not send a waiting mail whose link lapsed before its slot came', async () => {
		const t = setup();
		const { args, contactId } = await oneWaiting(t);
		await t.run((ctx) => ctx.db.patch(contactId, { doiTokenExpiresAt: NOW - 1 }));

		vi.setSystemTime(NOW + MINUTE);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
	});

	it('does not count a signup whose own, earlier mail already went out', async () => {
		const t = setup();
		const other = await createForm(t, { doubleOptIn: true });
		await submitMany(t, other, ['late@example.com']);
		const early = await getContactByEmail(t, 'late@example.com');
		if (!early) throw new Error('no contact');
		// Its link expired, so the next signup carries it to a new one.
		await t.run((ctx) => ctx.db.patch(early._id, { doiTokenExpiresAt: NOW }));
		vi.setSystemTime(NOW + 1_000);
		const { formId, args } = await oneWaiting(t);
		await t.run((ctx) => ctx.db.patch(formId, { isActive: false }));

		vi.setSystemTime(NOW + MINUTE + 1_000);
		expect(await t.mutation(internal.forms.confirmationQueue.sendDelayed, args)).toEqual({
			sent: false,
		});
	});

	it('mails a new link on the next signup when the waiting form and its signups are gone', async () => {
		const t = setup();
		const { formId, args, contactId } = await oneWaiting(t);
		await t.run(async (ctx) => {
			const rows = await ctx.db
				.query('formSubmissions')
				.withIndex('by_form_endpoint', (q) => q.eq('formEndpointId', formId))
				.collect();
			for (const row of rows) await ctx.db.delete(row._id);
			await ctx.db.delete(formId);
		});

		const other = await createForm(t, { doubleOptIn: true });
		await submitMany(t, other, ['late@example.com']);
		const token = (await t.run((ctx) => ctx.db.get(contactId)))?.doiConfirmationToken;
		expect(token).not.toBe(args.token);
		const [mail] = (await jobs(t, 'sendConfirmationEmail')).slice(-1);
		expect(mail?.args[0]).toMatchObject({ confirmationToken: token });
	});

	it('shares the waiting link while any signup on it is still wanted', async () => {
		const t = setup();
		const { formId, args, contactId } = await oneWaiting(t);
		const other = await createForm(t, { doubleOptIn: true });
		await submitMany(t, other, ['late@example.com']);
		await t.run((ctx) => ctx.db.patch(formId, { isActive: false }));

		await submitMany(t, other, ['late@example.com']);
		const contact = await t.run((ctx) => ctx.db.get(contactId));
		expect(contact?.doiConfirmationToken).toBe(args.token);
	});

	it('shows a repeat signup the send time of the mail it waits for', async () => {
		const t = setup();
		const { formId } = await oneWaiting(t);
		const [repeat] = await submitMany(t, formId, ['late@example.com']);
		if (!repeat?.ok) throw new Error('refused');
		expect((await getSubmission(t, repeat.submissionId))?.confirmationEmailSentAt).toBe(
			NOW + MINUTE
		);
		expect(await jobs(t, 'sendDelayed')).toHaveLength(1);
	});

	it('refuses a signup, and writes nothing, once a day of mail is waiting', async () => {
		const t = setup();
		const formId = await createForm(t, { doubleOptIn: true });
		const day = 24 * 60 * MINUTE;
		await t.run((ctx) => ctx.db.patch(formId, { confirmationsDelayedUntil: NOW + day }));

		const [refused] = await submitMany(t, formId, ['late@example.com']);
		expect(refused).toEqual({ ok: false, reason: 'confirmation_queue_full' });
		expect(await getContactByEmail(t, 'late@example.com')).toBeNull();

		vi.setSystemTime(NOW + MINUTE);
		const [accepted] = await submitMany(t, formId, ['late@example.com']);
		expect(accepted).toMatchObject({ ok: true, action: 'pending_confirmation' });
	});
});
