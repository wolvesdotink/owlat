/**
 * The automation email step's per-reason mapping of the Non-campaign send
 * intake's typed outcome (PIECE C2).
 *
 * The step used to catch a thrown `Error` from the enqueue mutation and
 * classify it by comparing `error.message` against an exported magic-string
 * constant — so only the ONE reason that had a constant was handled, and every
 * other refusal fell through to the generic failure branch. It now switches on
 * `outcome.reason` through a `Record<NonCampaignIntakeRejectionReason, …>` that
 * is total by construction.
 *
 * One test per reason, driven through the REAL `executeStep` walker so the
 * retry consequence of each mapping is visible:
 *   - `recipient_blocked` → the step COMPLETES as a no-op skip (no Send row, no
 *     `emailSendId`, no retry) — a permanent per-recipient state.
 *   - `no_delivery_provider` → the attempt FAILS, which is what makes a
 *     deployment-level misconfiguration visible; the step then waits for the
 *     fix (configurationWait.test.ts), and nothing is written meanwhile.
 *   - `abuse_blocked` → the attempt FAILS for the same reason. This gate is NEW:
 *     before C2 the non-campaign path had no abuse check at all, so a suspended
 *     instance still sent automation mail.
 *   - `sender_domain_unverified` → the attempt FAILS with the reason on its
 *     run: the default sender is not on a verified sending domain.
 *   - positive control: an enqueued Send row and a completed step carrying its
 *     `emailSendId`.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import schema from '../../schema';
import { internal } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import {
	createTestAutomation,
	createTestAutomationStep,
	createTestBlockedEmail,
	createTestContact,
	createTestDomain,
	createTestEmailTemplate,
	createTestInstanceSettings,
} from '../../__tests__/factories';
import { transactionalEmailPool } from '../../delivery/workpool';

vi.mock('../../delivery/workpool', () => ({
	transactionalEmailPool: {
		enqueueAction: vi.fn().mockResolvedValue(undefined),
	},
	campaignEmailPool: {
		enqueueAction: vi.fn().mockResolvedValue(undefined),
	},
}));

// `import.meta.glob('../../**')` omits the directory chain it climbed through,
// so the sibling `automations/*` modules — including the step module under
// test — are missing. Merge a second glob rooted at `automations/` and
// re-prefix its keys to the same `../../`-relative form.
const rootGlob = import.meta.glob('../../**/*.*s');
const automationsGlob = Object.fromEntries(
	Object.entries(import.meta.glob('../**/*.*s')).map(([path, mod]) => [
		path.replace(/^\.\.\//, '../../automations/'),
		mod,
	])
);
const modules = Object.fromEntries(
	Object.entries({ ...rootGlob, ...automationsGlob }).filter(
		([path]) =>
			!path.includes('sesActions') &&
			!path.includes('posthog') &&
			!path.includes('delivery/worker.ts') &&
			!path.includes('campaigns/testSend') &&
			!path.includes('delivery/workpool')
	)
);

const suppressed: Error[] = [];
const onRejection = (err: Error) => {
	if (
		err.message?.includes('Could not find module') ||
		err.message?.includes('Write outside of transaction')
	) {
		suppressed.push(err);
	} else {
		throw err;
	}
};
beforeEach(() => {
	suppressed.length = 0;
	vi.mocked(transactionalEmailPool.enqueueAction).mockClear();
	process.on('unhandledRejection', onRejection);
});
afterEach(() => {
	process.removeListener('unhandledRejection', onRejection);
	vi.unstubAllEnvs();
});

async function seedSettings(
	t: TestConvex<typeof schema>,
	overrides: Record<string, unknown> = {},
	options: { senderDomainStatus?: 'verified' | 'pending' } = {}
): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.insert(
			'domains',
			createTestDomain({
				domain: 'example.com',
				status: options.senderDomainStatus ?? 'verified',
				lastVerifiedAt: Date.now(),
			})
		);
		await ctx.db.insert(
			'instanceSettings',
			createTestInstanceSettings({
				defaultFromEmail: 'noreply@example.com',
				defaultFromName: 'Owlat',
				...overrides,
			})
		);
	});
}

async function seedActiveEmailAutomation(
	t: TestConvex<typeof schema>,
	contactEmail: string,
	overrides: {
		template?: Record<string, unknown>;
		contact?: Record<string, unknown>;
		subjectOverride?: string;
	} = {}
): Promise<{ automationRunId: Id<'automationRuns'>; stepRunId: Id<'automationStepRuns'> }> {
	return await t.run(async (ctx) => {
		const templateId = await ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({
				subject: 'Welcome {{firstName}}',
				htmlContent: '<p>Hello {{firstName}}</p>',
				...overrides.template,
			})
		);
		const automationId = await ctx.db.insert(
			'automations',
			createTestAutomation({ status: 'active' })
		);
		const stepId = await ctx.db.insert(
			'automationSteps',
			createTestAutomationStep({
				automationId,
				stepIndex: 0,
				stepType: 'email',
				config: {
					emailTemplateId: templateId,
					...(overrides.subjectOverride && { subjectOverride: overrides.subjectOverride }),
				},
			})
		);
		const contactId = await ctx.db.insert(
			'contacts',
			createTestContact({ email: contactEmail, firstName: 'Pat', ...overrides.contact })
		);
		const now = Date.now();
		const automationRunId = await ctx.db.insert('automationRuns', {
			automationId,
			contactId,
			currentStepIndex: 0,
			stepsExecuted: 0,
			status: 'running' as const,
			startedAt: now,
			triggeredBy: 'manual',
		});
		const stepRunId = await ctx.db.insert('automationStepRuns', {
			automationRunId,
			automationStepId: stepId,
			stepIndex: 0,
			stepType: 'email' as const,
			status: 'pending' as const,
			scheduledAt: now,
		});
		return { automationRunId, stepRunId };
	});
}

describe('automation email step — intake rejection mapping', () => {
	it('recipient_blocked → completes as a no-op skip with no Send row', async () => {
		const t = convexTest(schema, modules);
		await seedSettings(t);
		await t.run(async (ctx) => {
			await ctx.db.insert(
				'blockedEmails',
				createTestBlockedEmail({ email: 'blocked@example.com', reason: 'complained' })
			);
		});
		const { automationRunId, stepRunId } = await seedActiveEmailAutomation(
			t,
			'blocked@example.com'
		);

		const result = await t.action(internal.automations.stepWalker.executeStep, {
			automationRunId,
			stepRunId,
		});

		// The run advances/completes — the blocked recipient is a clean skip, not
		// a retryable failure. NOTHING is rescheduled.
		expect(result.success).toBe(true);
		expect(result.retrying).toBeUndefined();

		// No Send row was produced for the suppressed recipient.
		const rows = await t.run(async (ctx) => ctx.db.query('transactionalSends').collect());
		expect(rows).toHaveLength(0);

		// The step run completed with no emailSendId (a no-op skip).
		const stepRun = await t.run(async (ctx) => ctx.db.get(stepRunId));
		expect(stepRun?.status).toBe('completed');
		expect(stepRun?.emailSendId).toBeUndefined();
	});

	it('no_delivery_provider → fails the step, writes no row, and surfaces the operator detail', async () => {
		const t = convexTest(schema, modules);
		await seedSettings(t);
		const { automationRunId, stepRunId } = await seedActiveEmailAutomation(
			t,
			'allowed@example.com'
		);
		vi.stubEnv('EMAIL_PROVIDER', '');
		vi.stubEnv('MTA_API_URL', '');
		vi.stubEnv('MTA_API_KEY', '');

		const result = await t.action(internal.automations.stepWalker.executeStep, {
			automationRunId,
			stepRunId,
		});

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/EMAIL_PROVIDER/);
		const rows = await t.run(async (ctx) => ctx.db.query('transactionalSends').collect());
		expect(rows).toHaveLength(0);
	});

	it('abuse_blocked → fails the step and writes no row when the instance is suspended', async () => {
		const t = convexTest(schema, modules);
		await seedSettings(t, { abuseStatus: 'suspended' });
		const { automationRunId, stepRunId } = await seedActiveEmailAutomation(
			t,
			'allowed@example.com'
		);

		const result = await t.action(internal.automations.stepWalker.executeStep, {
			automationRunId,
			stepRunId,
		});

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/suspended/i);
		const rows = await t.run(async (ctx) => ctx.db.query('transactionalSends').collect());
		expect(rows).toHaveLength(0);
	});

	it('sender_domain_unverified → fails the step with the reason on its run and writes no row', async () => {
		const t = convexTest(schema, modules);
		await seedSettings(t, {}, { senderDomainStatus: 'pending' });
		const { automationRunId, stepRunId } = await seedActiveEmailAutomation(
			t,
			'allowed@example.com'
		);

		const result = await t.action(internal.automations.stepWalker.executeStep, {
			automationRunId,
			stepRunId,
		});

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/"example\.com" is not verified/);
		const rows = await t.run(async (ctx) => ctx.db.query('transactionalSends').collect());
		expect(rows).toHaveLength(0);
		// A fault of the sending setup: the step waits for the fix rather than
		// retrying (configurationWait.test.ts), with the reason on its run.
		expect(result.waiting).toBe(true);
		const stepRun = await t.run(async (ctx) => ctx.db.get(stepRunId));
		expect(stepRun?.errorMessage).toMatch(/"example\.com" is not verified/);
	});

	it('enqueues a Send row for a non-blocked contact (positive control)', async () => {
		const t = convexTest(schema, modules);
		await seedSettings(t);
		const { automationRunId, stepRunId } = await seedActiveEmailAutomation(
			t,
			'allowed@example.com'
		);

		const result = await t.action(internal.automations.stepWalker.executeStep, {
			automationRunId,
			stepRunId,
		});
		expect(result.success).toBe(true);

		const rows = await t.run(async (ctx) => ctx.db.query('transactionalSends').collect());
		expect(rows).toHaveLength(1);
		expect(rows[0]?.kind).toBe('automation');
		expect(rows[0]?.email).toBe('allowed@example.com');
		expect(rows[0]?.status).toBe('queued');

		const stepRun = await t.run(async (ctx) => ctx.db.get(stepRunId));
		expect(stepRun?.status).toBe('completed');
		expect(stepRun?.emailSendId).toBe(rows[0]?._id);
	});
});

describe('automation email step — content in the language of the contact', () => {
	const TRANSLATED = {
		defaultLanguage: 'en',
		supportedLanguages: ['en', 'de', 'fr'],
		plainTextContent: 'Hello {{firstName}}, by hand\n{{unsubscribe_link}}',
		htmlTranslations: JSON.stringify({
			de: { subject: 'Willkommen {{firstName}}', htmlContent: '<p>Hallo {{firstName}}</p>' },
			es: { subject: 'Hola {{firstName}}', htmlContent: '<p>Hola {{firstName}}</p>' },
		}),
	};
	const DEFAULT_CONTENT = {
		subject: 'Welcome Pat',
		htmlContent: '<p>Hello Pat</p>',
		// The worker fills the link next to the footer, in both parts.
		plainTextContent: 'Hello Pat, by hand\n{{unsubscribe_link}}',
	};

	/** The content of the one envelope the step enqueued, with its footer language. */
	async function enqueuedContent(
		overrides: Parameters<typeof seedActiveEmailAutomation>[2]
	): Promise<{ template: unknown; footerLanguage: unknown }> {
		const t = convexTest(schema, modules);
		await seedSettings(t);
		const ids = await seedActiveEmailAutomation(t, 'reader@example.com', overrides);
		const result = await t.action(internal.automations.stepWalker.executeStep, ids);
		expect(result.success).toBe(true);
		const calls = vi.mocked(transactionalEmailPool.enqueueAction).mock.calls;
		expect(calls).toHaveLength(1);
		const { envelopeInput } = calls[0]![2] as {
			envelopeInput: { template: unknown; footerLanguage?: string };
		};
		return { template: envelopeInput.template, footerLanguage: envelopeInput.footerLanguage };
	}

	it('sends the translation, without the default language text body', async () => {
		expect(await enqueuedContent({ template: TRANSLATED, contact: { language: 'de' } })).toEqual({
			template: { subject: 'Willkommen Pat', htmlContent: '<p>Hallo Pat</p>' },
			footerLanguage: 'de',
		});
	});

	it("keeps the step's own subject in every language", async () => {
		expect(
			await enqueuedContent({
				template: TRANSLATED,
				contact: { language: 'de' },
				subjectOverride: 'For {{firstName}}',
			})
		).toMatchObject({ template: { subject: 'For Pat', htmlContent: '<p>Hallo Pat</p>' } });
	});

	it.each([
		['no language', undefined],
		['the default language', 'en'],
		['a supported language with no rendered translation', 'fr'],
		['a language removed from the template', 'es'],
	])(
		'sends the default content and its text body to a contact with %s',
		async (_label, language) => {
			expect(await enqueuedContent({ template: TRANSLATED, contact: { language } })).toEqual({
				template: DEFAULT_CONTENT,
				footerLanguage: 'en',
			});
		}
	);
});

describe('automation email step — custom contact properties', () => {
	it('fills their values in the subject, the html and the text', async () => {
		const t = convexTest(schema, modules);
		await seedSettings(t);
		const ids = await seedActiveEmailAutomation(t, 'reader@example.com', {
			template: {
				subject: 'For {{company}}',
				htmlContent: '<p>{{company}}, {{unsubscribe_link}}</p>',
				plainTextContent: '{{company}}',
			},
		});
		await t.run(async (ctx) => {
			const contact = await ctx.db.query('contacts').first();
			for (const key of ['company', 'unsubscribe_link']) {
				const propertyId = await ctx.db.insert('contactProperties', {
					key,
					label: key,
					type: 'string',
					createdAt: Date.now(),
				});
				await ctx.db.insert('contactPropertyValues', {
					contactId: contact!._id,
					propertyId,
					value: 'Fern & Co',
					createdAt: Date.now(),
					updatedAt: Date.now(),
				});
			}
		});

		const result = await t.action(internal.automations.stepWalker.executeStep, ids);

		expect(result.success).toBe(true);
		const [call] = vi.mocked(transactionalEmailPool.enqueueAction).mock.calls;
		expect(call![2]).toMatchObject({
			envelopeInput: {
				template: {
					subject: 'For Fern & Co',
					htmlContent: '<p>Fern &amp; Co, {{unsubscribe_link}}</p>',
					plainTextContent: 'Fern & Co',
				},
			},
		});
	});
});
