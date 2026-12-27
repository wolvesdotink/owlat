/**
 * What the test-send actions (`campaigns/testSend.ts`) write: the queued test
 * Sends and their retention callbacks, the self-healed default sender, and the
 * per-user rate-limit token, including which refusals still spend one.
 */

import { convexTest, type TestConvex } from 'convex-test';
import rateLimiterTest from '@convex-dev/rate-limiter/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../schema';
import { CONDITION_REGION_END, conditionRegionStart } from '@owlat/shared/sendRegions';
import { api, internal } from '../_generated/api';
import type { Id } from '../_generated/dataModel';
import {
	createTestCampaign,
	createTestDomain,
	createTestEmailTemplate,
	createTestInstanceSettings,
	createTestTransactionalEmail,
} from './factories';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	const session = { userId: 'member-1', role: 'owner', activeOrganizationId: 'org-1' };
	return {
		...actual,
		requireOrgPermission: vi.fn().mockResolvedValue(session),
		requireOrgMember: vi.fn().mockResolvedValue(session),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue(session.userId),
		getMutationContext: vi.fn().mockResolvedValue(session),
	};
});

// The Workpool component is not registered here; the queued row is the record.
vi.mock('../delivery/workpool', () => ({
	transactionalEmailPool: { enqueueAction: vi.fn().mockResolvedValue(undefined) },
	campaignEmailPool: { enqueueAction: vi.fn().mockResolvedValue(undefined) },
}));

const allModules = import.meta.glob('../**/*.*s');
const modules = Object.fromEntries(
	Object.entries(allModules).filter(
		([path]) =>
			!path.includes('sesActions') &&
			!path.includes('posthog') &&
			!path.includes('delivery/worker.ts') &&
			!path.includes('delivery/workpool')
	)
);

const MEMBERS = ['ann@example.com', 'bob@example.com'];

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubEnv('EMAIL_PROVIDER', 'mta');
	vi.stubEnv('MTA_API_URL', 'https://mta.example.com');
	vi.stubEnv('MTA_API_KEY', 'test-key');
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

type Harness = TestConvex<typeof schema>;

/** A verified domain, the org default sender (not yet curated) and two members. */
async function setup(): Promise<{ t: Harness; campaignId: Id<'campaigns'> }> {
	const t = convexTest(schema, modules);
	rateLimiterTest.register(t);
	const campaignId = await t.run(async (ctx) => {
		const now = Date.now();
		await ctx.db.insert(
			'domains',
			createTestDomain({ domain: 'example.com', status: 'verified', lastVerifiedAt: now })
		);
		await ctx.db.insert(
			'instanceSettings',
			createTestInstanceSettings({
				defaultFromName: 'Example News',
				defaultFromEmail: 'news@example.com',
				isCustomCampaignSendersAllowed: false,
			})
		);
		for (const [i, email] of MEMBERS.entries()) {
			await ctx.db.insert('userProfiles', {
				authUserId: `member-${i + 1}`,
				email,
				name: `Member ${i + 1}`,
				createdAt: now,
				updatedAt: now,
			});
		}
		const templateId = await ctx.db.insert(
			'emailTemplates',
			createTestEmailTemplate({
				subject: 'Hello {{firstName}}',
				htmlContent: '<p>Hi {{firstName}}</p>',
				defaultLanguage: 'en',
			})
		);
		return await ctx.db.insert(
			'campaigns',
			createTestCampaign({
				status: 'draft',
				emailTemplateId: templateId,
				fromEmail: 'news@example.com',
				fromName: 'Example News',
				replyTo: 'reply@example.com',
				subject: undefined,
			})
		);
	});
	return { t, campaignId };
}

async function written(t: Harness) {
	return await t.run(async (ctx) => ({
		sends: await ctx.db.query('transactionalSends').collect(),
		senders: await ctx.db.query('campaignSenders').collect(),
		retention: (await ctx.db.system.query('_scheduled_functions').collect()).filter(
			(job) =>
				job.state.kind === 'pending' &&
				job.name === 'delivery/enqueueTestSend:deleteExpiredTestSend'
		),
	}));
}

/** Spend the caller's whole burst (20 tokens) on refused recipients. */
async function spendBurstOnOutsiders(send: () => Promise<unknown>) {
	for (let i = 0; i < 20; i++) {
		await expect(send()).rejects.toThrow(/only be sent to your organization's own member/);
	}
}

const textBlock = (id: string, html: string, extra: Record<string, unknown> = {}) => ({
	id,
	type: 'text',
	content: { html, ...extra },
});

describe('sendTestEmail', () => {
	it('queues one test Send, seeds the default sender and schedules its retention', async () => {
		const { t, campaignId } = await setup();
		const { transactionalEmailPool } = await import('../delivery/workpool');
		const enqueueAction = vi.mocked(transactionalEmailPool.enqueueAction);
		enqueueAction.mockClear();

		const result = await t.action(api.campaigns.testSend.sendTestEmail, {
			campaignId,
			testEmail: 'ann@example.com',
		});

		const state = await written(t);
		expect(state.sends).toHaveLength(1);
		expect(state.sends[0]).toMatchObject({
			kind: 'test',
			email: 'ann@example.com',
			subject: '[TEST] Hello Test',
			status: 'queued',
		});
		expect(result).toEqual({
			success: true,
			id: state.sends[0]!._id,
			message: 'Test email queued for ann@example.com',
			language: 'en',
		});
		expect(state.senders).toHaveLength(1);
		expect(state.senders[0]).toMatchObject({ email: 'news@example.com', isDefault: true });
		expect(state.retention.map((job) => job.args[0])).toEqual([
			{ sendId: state.sends[0]!._id, queuedAt: state.sends[0]!.queuedAt },
		]);
		expect(enqueueAction.mock.calls).toHaveLength(1);
		expect(enqueueAction.mock.calls[0]?.[2]).toMatchObject({
			envelopeInput: {
				kind: 'transactional',
				deliveryDomain: 'member_test',
				to: 'ann@example.com',
				from: expect.stringContaining('news@example.com'),
				replyTo: 'reply@example.com',
				organizationId: 'org-1',
				sendId: state.sends[0]!._id,
				template: { subject: '[TEST] Hello Test', htmlContent: expect.stringContaining('Hi Test') },
			},
		});
	});

	it('shows the label of a custom property without a fallback, and decides no condition by it', async () => {
		const { t, campaignId } = await setup();
		await t.run(async (ctx) => {
			const campaign = (await ctx.db.get(campaignId))!;
			const condition = conditionRegionStart({ variable: 'company', operator: 'exists' });
			await ctx.db.patch(campaign.emailTemplateId!, {
				subject: 'News for {{company}}',
				htmlContent: `<p>{{company}}, {{plan|'your plan'}}</p>${condition}<p>shown</p>${CONDITION_REGION_END}`,
			});
			for (const [key, label] of [
				['company', 'Company name'],
				['plan', 'Plan tier'],
			] as const) {
				await ctx.db.insert('contactProperties', {
					key,
					label,
					type: 'string',
					createdAt: Date.now(),
				});
			}
		});
		const { transactionalEmailPool } = await import('../delivery/workpool');
		const enqueueAction = vi.mocked(transactionalEmailPool.enqueueAction);
		enqueueAction.mockClear();

		await t.action(api.campaigns.testSend.sendTestEmail, {
			campaignId,
			testEmail: 'ann@example.com',
		});

		expect(enqueueAction.mock.calls[0]?.[2]).toMatchObject({
			envelopeInput: {
				template: {
					subject: '[TEST] News for Company name',
					htmlContent: expect.stringContaining('<p>Company name, your plan</p>'),
				},
			},
		});
		expect(JSON.stringify(enqueueAction.mock.calls[0]?.[2])).not.toContain('shown');
	});

	it('carries the Gmail promotion a recipient gets', async () => {
		const { t, campaignId } = await setup();
		await t.run(async (ctx) => {
			const campaign = (await ctx.db.get(campaignId))!;
			await ctx.db.patch(campaign.emailTemplateId!, {
				htmlContent: '<html><head></head><body>Hi</body></html>',
			});
			await ctx.db.patch(campaignId, {
				gmailPromotion: { description: '20% off', timeZone: 'UTC' },
			});
		});
		const { transactionalEmailPool } = await import('../delivery/workpool');
		const enqueueAction = vi.mocked(transactionalEmailPool.enqueueAction);
		enqueueAction.mockClear();

		await t.action(api.campaigns.testSend.sendTestEmail, {
			campaignId,
			testEmail: 'ann@example.com',
		});

		expect(enqueueAction.mock.calls[0]?.[2]).toMatchObject({
			envelopeInput: {
				template: { htmlContent: expect.stringMatching(/"description":"20% off".*<\/head>/) },
			},
		});
	});

	it('shows what recipients get: the footer with the postal address and the one-click pair, acting on nobody', async () => {
		vi.stubEnv('SITE_URL', 'https://app.example.com');
		vi.stubEnv('CONVEX_SITE_URL', 'https://convex.example.com');
		vi.stubEnv('UNSUBSCRIBE_SECRET', 'test-secret');
		const { t, campaignId } = await setup();
		await t.run(async (ctx) => {
			const settings = await ctx.db.query('instanceSettings').first();
			await ctx.db.patch(settings!._id, {
				brandKit: { footerCompanyName: 'Example GmbH', footerAddress: '1 Example Street' },
			});
		});
		const { transactionalEmailPool } = await import('../delivery/workpool');
		const enqueueAction = vi.mocked(transactionalEmailPool.enqueueAction);
		enqueueAction.mockClear();

		await t.action(api.campaigns.testSend.sendTestEmail, {
			campaignId,
			testEmail: 'ann@example.com',
		});

		const call = enqueueAction.mock.calls[0];
		if (!call) throw new Error('no test Send was queued');
		const envelope = (
			call[2] as {
				envelopeInput: {
					headers?: Record<string, string>;
					template: { htmlContent: string; plainTextContent?: string };
				};
			}
		).envelopeInput;
		expect(envelope.headers).toEqual({
			'List-Unsubscribe': '<https://convex.example.com/unsub/test-preview>',
			'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		});
		const html = envelope.template.htmlContent;
		expect(html).toContain('Example GmbH<br>1 Example Street');
		expect(html).toContain('href="https://app.example.com/unsubscribe?preview=test"');
		expect(html).toContain('href="https://app.example.com/preferences?preview=test"');
		// No token, no tracking: nothing in a preview reaches a contact or a statistic.
		expect(html).not.toContain('token=');
		expect(html).not.toContain('/t/c/');
		expect(html).not.toContain('/t/o/');
		expect(envelope.template.plainTextContent).toContain(
			'Unsubscribe: https://app.example.com/unsubscribe?preview=test'
		);
	});

	it('a refused recipient still spends a rate-limit token and queues nothing', async () => {
		const { t, campaignId } = await setup();
		const send = (testEmail: string) =>
			t.action(api.campaigns.testSend.sendTestEmail, { campaignId, testEmail });

		await spendBurstOnOutsiders(() => send('outsider@example.org'));
		await expect(send('ann@example.com')).rejects.toThrow(/Too many test emails/);

		expect((await written(t)).sends).toEqual([]);
	});

	it('without a delivery provider: refuses, queues nothing, and the token stays spent', async () => {
		const { t, campaignId } = await setup();
		vi.stubEnv('EMAIL_PROVIDER', '');
		const send = () =>
			t.action(api.campaigns.testSend.sendTestEmail, { campaignId, testEmail: 'ann@example.com' });

		await expect(send()).rejects.toThrow(/No email delivery provider is configured/);
		expect((await written(t)).sends).toEqual([]);

		for (let i = 0; i < 19; i++) await expect(send()).rejects.toThrow(/No email delivery provider/);
		await expect(send()).rejects.toThrow(/Too many test emails/);
	});
});

describe('sendTestEmailFromTemplate', () => {
	const preview = {
		content: JSON.stringify([textBlock('b1', '<p>Hi {{firstName}}</p>')]),
		subject: 'Preview {{firstName}}',
		fromEmail: 'news@example.com',
		fromName: 'Example News',
		sampleData: { firstName: 'Sam' },
	};

	it('queues one test Send per recipient with the composed preview', async () => {
		const { t } = await setup();

		const result = await t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
			...preview,
			testEmails: MEMBERS,
		});

		expect(result).toEqual({
			success: true,
			results: MEMBERS.map((email) => ({ email, success: true })),
			message: `Test emails queued for ${MEMBERS.join(', ')}`,
		});
		const state = await written(t);
		expect(state.sends.map((send) => [send.email, send.subject, send.kind]).sort()).toEqual([
			['ann@example.com', '[TEST] Preview Sam', 'test'],
			['bob@example.com', '[TEST] Preview Sam', 'test'],
		]);
		expect(state.retention).toHaveLength(2);
		expect(state.senders.map((sender) => sender.email)).toEqual(['news@example.com']);
	});

	it('one refused recipient refuses the whole call and still spends the token', async () => {
		const { t } = await setup();
		const send = (testEmails: string[]) =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, { ...preview, testEmails });

		await spendBurstOnOutsiders(() => send(['ann@example.com', 'outsider@example.org']));
		await expect(send(['ann@example.com'])).rejects.toThrow(/Too many test emails/);

		expect((await written(t)).sends).toEqual([]);
	});

	it('without a delivery provider: names every recipient that failed and queues nothing', async () => {
		const { t } = await setup();
		vi.stubEnv('EMAIL_PROVIDER', '');

		await expect(
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...preview,
				testEmails: MEMBERS,
			})
		).rejects.toThrow(
			/Failed to send test emails: ann@example\.com: No email delivery provider.*bob@example\.com: No email delivery provider/
		);
		expect((await written(t)).sends).toEqual([]);
	});
});

describe('sendTestEmailFromTemplate renders what a send delivers', () => {
	const from = { fromEmail: 'news@example.com', testEmails: ['ann@example.com'] };

	/** The html and text of the one test Send `run` queues. */
	async function queuedTemplate(run: () => Promise<unknown>) {
		const { transactionalEmailPool } = await import('../delivery/workpool');
		const enqueueAction = vi.mocked(transactionalEmailPool.enqueueAction);
		enqueueAction.mockClear();
		await run();
		expect(enqueueAction.mock.calls).toHaveLength(1);
		const args = enqueueAction.mock.calls[0]?.[2] as {
			envelopeInput: { template: { htmlContent: string; plainTextContent: string } };
		};
		return args.envelopeInput.template;
	}

	it('sends the unsaved blocks exactly as a save of them is stored, personalized', async () => {
		const { t } = await setup();
		const templateId = await t.run(async (ctx) => {
			const settings = await ctx.db.query('instanceSettings').first();
			await ctx.db.patch(settings!._id, {
				emailTheme: {
					primaryColor: '#123456',
					fontFamily: 'Georgia, serif',
					backgroundColor: '#fafafa',
				},
			});
			return await ctx.db.insert(
				'emailTemplates',
				createTestEmailTemplate({
					status: 'draft',
					// No footer, so the test is the stored body and nothing else.
					type: 'transactional',
					content: JSON.stringify([textBlock('b1', '<p>Saved text</p>')]),
					previewText: 'Preview for {{firstName}}',
					defaultLanguage: 'ar',
					isLightOnly: true,
				})
			);
		});
		const content = JSON.stringify([
			textBlock('b1', '<p>Hi {{firstName}}<img src="x" onerror="alert(1)"></p>'),
			{ id: 'b2', type: 'button', content: { text: 'Open', url: 'https://example.com' } },
		]);

		const sent = await queuedTemplate(() =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				templateId,
				content,
				subject: 'Draft',
				sampleData: { firstName: 'Sam' },
			})
		);
		expect((await t.run((ctx) => ctx.db.get(templateId)))!.content).toContain('Saved text');

		await t.mutation(api.emailTemplates.emails.update, { templateId, content });
		const saved = (await t.run((ctx) => ctx.db.get(templateId)))!;
		const personalized = (body: string) => body.replaceAll('{{firstName}}', 'Sam');
		// A stored body leaves its title empty, and the send fills in the subject.
		const titled = saved.htmlContent!.replace('<title></title>', '<title>Draft</title>');
		expect(sent.htmlContent).toBe(personalized(titled));
		expect(sent.plainTextContent).toBe(personalized(saved.plainTextContent!));
		expect(sent.htmlContent).toContain('Hi Sam');
		expect(sent.htmlContent).toContain('dir="rtl"');
		expect(sent.htmlContent).toContain('content="light only"');
		expect(sent.htmlContent).not.toContain('onerror');
	});

	it('carries the marketing footer once, in the language of the email', async () => {
		vi.stubEnv('SITE_URL', 'https://app.example.com');
		const { t } = await setup();
		const templateId = await t.run((ctx) =>
			ctx.db.insert(
				'emailTemplates',
				createTestEmailTemplate({ type: 'marketing', defaultLanguage: 'de' })
			)
		);

		const sent = await queuedTemplate(() =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				templateId,
				content: JSON.stringify([textBlock('b1', '<p>Hallo</p>')]),
				subject: 'Entwurf',
			})
		);

		expect(sent.htmlContent.match(/unsubscribe\?preview=test/g)).toHaveLength(1);
		expect(sent.htmlContent).toContain('Abmelden');
		expect(sent.htmlContent).toContain('lang="de"');
	});

	describe('in a language the email is translated into', () => {
		const translated = {
			content: JSON.stringify([textBlock('b1', '<p>Saved text</p>')]),
			defaultLanguage: 'en',
			supportedLanguages: ['en', 'de', 'fr'],
			translations: JSON.stringify({
				de: {
					subject: 'Hallo {{firstName}}',
					previewText: 'Vorschau',
					blocks: { b1: { html: '<p>Guten Tag {{firstName}}</p>' } },
				},
			}),
		};
		const draft = {
			...from,
			content: JSON.stringify([
				textBlock('b1', '<p>Hello {{firstName}}</p>'),
				textBlock('b2', '<p>Not saved yet</p>'),
			]),
			subject: 'Hello',
			plainTextOverride: 'Written by hand, in English',
			sampleData: { firstName: 'Sam' },
		};

		it('lays the translation over the unsaved blocks, with its subject and no English text', async () => {
			vi.stubEnv('SITE_URL', 'https://app.example.com');
			const { t } = await setup();
			const templateId = await t.run((ctx) =>
				ctx.db.insert(
					'emailTemplates',
					createTestEmailTemplate({ type: 'marketing', ...translated })
				)
			);

			const sent = await queuedTemplate(() =>
				t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
					...draft,
					templateId,
					language: 'de',
				})
			);

			expect((await written(t)).sends[0]?.subject).toBe('[TEST (DE)] Hallo Sam');
			for (const body of [sent.htmlContent, sent.plainTextContent]) {
				expect(body).toContain('Guten Tag Sam');
				expect(body).toContain('Not saved yet');
				expect(body).not.toContain('Hello');
				expect(body).not.toContain('Written by hand');
			}
			expect(sent.htmlContent).toContain('Vorschau');
			expect(sent.htmlContent).toContain('lang="de"');
			expect(sent.htmlContent).toContain('Abmelden');
		});

		it('does the same for a transactional email', async () => {
			const { t } = await setup();
			const transactionalEmailId = await t.run((ctx) =>
				ctx.db.insert(
					'transactionalEmails',
					createTestTransactionalEmail({
						status: 'draft',
						fromEmail: 'news@example.com',
						...translated,
					})
				)
			);
			const sent = await queuedTemplate(() =>
				t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
					...draft,
					transactionalEmailId,
					language: 'de',
				})
			);
			expect(sent.htmlContent).toContain('Guten Tag Sam');
			expect((await written(t)).sends[0]?.subject).toBe('[TEST (DE)] Hallo Sam');
		});

		it.each(['en', 'fr', 'es'])(
			'sends the default version for %s, as a send without that translation does',
			async (language) => {
				const { t } = await setup();
				const templateId = await t.run((ctx) =>
					ctx.db.insert('emailTemplates', createTestEmailTemplate(translated))
				);
				const sent = await queuedTemplate(() =>
					t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
						...draft,
						templateId,
						language,
					})
				);
				expect(sent.htmlContent).toContain('Hello Sam');
				expect(sent.plainTextContent).toContain('Written by hand');
				expect((await written(t)).sends[0]?.subject).toBe('[TEST] Hello');
			}
		);
	});

	it('takes English for the default of an email that names none', async () => {
		const { t } = await setup();
		const templateId = await t.run((ctx) =>
			ctx.db.insert(
				'emailTemplates',
				createTestEmailTemplate({
					defaultLanguage: undefined,
					supportedLanguages: ['en'],
					translations: JSON.stringify({ en: { subject: 'Stale', blocks: {} } }),
				})
			)
		);
		await queuedTemplate(() =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				templateId,
				content: JSON.stringify([textBlock('b1', '<p>Hello</p>')]),
				subject: 'Current',
				language: 'en',
			})
		);
		expect((await written(t)).sends[0]?.subject).toBe('[TEST] Current');
	});

	it('resolves a transactional email against the sample data, lists included', async () => {
		const { t } = await setup();
		const transactionalEmailId = await t.run((ctx) =>
			ctx.db.insert(
				'transactionalEmails',
				createTestTransactionalEmail({
					status: 'draft',
					fromEmail: 'news@example.com',
					dataVariablesSchema: { items: 'array', isExpress: 'boolean' },
				})
			)
		);

		const sent = await queuedTemplate(() =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				transactionalEmailId,
				content: JSON.stringify([
					textBlock('line', '<p>{{item.name}} no. {{$index}}</p>', {
						repeat: { variable: 'items', itemAlias: 'item' },
					}),
					textBlock('fast', '<p>Express</p>', {
						condition: { variable: 'isExpress', operator: 'equals', value: 'true' },
					}),
					textBlock('slow', '<p>Standard</p>', {
						condition: { variable: 'isExpress', operator: 'notEquals', value: 'true' },
					}),
				]),
				subject: 'Order',
				previewText: 'Your {{isExpress}} order',
				dataVariables: { items: '[{"name":"Tent"},{"name":"<b>Stove</b>"}]', isExpress: 'true' },
			})
		);

		for (const body of [sent.htmlContent, sent.plainTextContent]) {
			expect(body).toContain('Tent no. 0');
			expect(body).toContain('no. 1');
			expect(body).toContain('Express');
			expect(body).not.toContain('Standard');
			expect(body).not.toContain('owlat:');
		}
		expect(sent.htmlContent).toContain('&lt;b&gt;Stove&lt;/b&gt;');
		expect(sent.htmlContent).toContain('Your true order');
	});

	it('a marketing email decides its conditions by the sample contact', async () => {
		const { t } = await setup();
		const sent = await queuedTemplate(() =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				content: JSON.stringify([
					textBlock('known', '<p>Welcome back</p>', {
						condition: { variable: 'firstName', operator: 'exists' },
					}),
					textBlock('ada', '<p>Only for Ada</p>', {
						condition: { variable: 'firstName', operator: 'equals', value: 'Ada' },
					}),
				]),
				subject: 'News',
				sampleData: { firstName: 'Sam' },
			})
		);
		for (const body of [sent.htmlContent, sent.plainTextContent]) {
			expect(body).toContain('Welcome back');
			expect(body).not.toContain('Only for Ada');
			expect(body).not.toContain('owlat:');
		}
	});

	it("sends the author's own text body when the editor has one", async () => {
		const { t } = await setup();
		const sent = await queuedTemplate(() =>
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				content: JSON.stringify([textBlock('b1', '<p>Hi</p>')]),
				subject: 'Block',
				plainTextOverride: 'Written by hand for {{firstName}}',
				sampleData: { firstName: 'Sam' },
			})
		);
		expect(sent.plainTextContent).toBe('Written by hand for Sam');
	});

	it('needs the permission a save needs, and queues nothing without it', async () => {
		const { t } = await setup();
		const { requireOrgPermission } = await import('../lib/sessionOrganization');
		vi.mocked(requireOrgPermission).mockRejectedValueOnce(new Error('forbidden'));

		await expect(
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				content: '[]',
				subject: 'Draft',
			})
		).rejects.toThrow('forbidden');
		expect(vi.mocked(requireOrgPermission).mock.lastCall?.[1]).toBe('templates:manage');
		expect((await written(t)).sends).toEqual([]);
	});

	it('never sends html from the client: an editor that sends no blocks must reload', async () => {
		const { t } = await setup();
		await expect(
			t.action(api.campaigns.testSend.sendTestEmailFromTemplate, {
				...from,
				htmlContent: '<p>Client html</p>',
				subject: 'Draft',
			})
		).rejects.toThrow(/Reload the page/);
		expect((await written(t)).sends).toEqual([]);
	});
});

describe('commitTestSends', () => {
	it('refuses a domain that lost verification after the action read it, writing nothing', async () => {
		const { t } = await setup();
		await t.run(async (ctx) => {
			// The sender gate alone would pass: custom senders are allowed.
			const settings = await ctx.db.query('instanceSettings').first();
			await ctx.db.patch(settings!._id, { isCustomCampaignSendersAllowed: true });
			const domain = await ctx.db.query('domains').first();
			await ctx.db.patch(domain!._id, { status: 'pending' });
		});

		const outcome = await t.mutation(internal.campaigns.testSendCommit.commitTestSends, {
			fromEmail: 'news@example.com',
			from: 'Example News <news@example.com>',
			subject: '[TEST] Hello',
			html: '<p>Hi</p>',
			recipients: ['ann@example.com'],
		});

		expect(outcome).toMatchObject({ kind: 'domain_not_verified' });
		expect(await written(t)).toEqual({ sends: [], senders: [], retention: [] });
	});
});
