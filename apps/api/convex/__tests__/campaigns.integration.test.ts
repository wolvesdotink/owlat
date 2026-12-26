import { convexTest } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import schema from '../schema';
import { api, internal } from '../_generated/api';
import {
	createTestCampaign,
	createTestEmailSend,
	createTestEmailSendWithHistory,
	createTestContact,
	createTestEmailTemplate,
	createTestSegment,
} from './factories';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';
import type { GmailPromotion } from '../lib/validators/campaigns';

vi.mock('../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../lib/sessionOrganization');
	return {
		...actual,
		requireOrgMember: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
		isActiveOrgMember: vi.fn().mockResolvedValue(true),
		getUserIdFromSession: vi.fn().mockResolvedValue('test-user'),
		getMutationContext: vi.fn().mockResolvedValue({ userId: 'test-user', role: 'owner' }),
	};
});

const modules = import.meta.glob('../**/*.*s');

// ============ A/B Testing Query ============

describe('campaigns.getABTestStats', () => {
	it('should return null for non-AB test campaign', async () => {
		const t = convexTest(schema, modules);
		let campaignId: Id<'campaigns'>;

		await t.run(async (ctx) => {
			campaignId = await ctx.db.insert('campaigns', createTestCampaign({ isABTest: false }));
		});

		const stats = await t.query(api.campaigns.abTest.getABTestStats, {
			campaignId: campaignId!,
		});

		expect(stats).toBeNull();
	});

	it('should return AB test stats with zero sends', async () => {
		const t = convexTest(schema, modules);
		let campaignId: Id<'campaigns'>;

		await t.run(async (ctx) => {
			campaignId = await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					isABTest: true,
					abTestConfig: {
						testType: 'subject',
						variantBSubject: 'Alt Subject',
						splitPercentage: 20,
						winnerCriteria: 'open_rate',
					},
					abTestStatus: 'testing',
				})
			);
		});

		const stats = await t.query(api.campaigns.abTest.getABTestStats, {
			campaignId: campaignId!,
		});

		expect(stats).toBeDefined();
		expect(stats!.status).toBe('testing');
		expect(stats!.config).toBeDefined();
		expect(stats!.config!.testType).toBe('subject');
		expect(stats!.config!.splitPercentage).toBe(20);
		expect(stats!.variantA.sent).toBe(0);
		expect(stats!.variantA.openRate).toBe(0);
		expect(stats!.variantB.sent).toBe(0);
		expect(stats!.variantB.openRate).toBe(0);
	});

	it('should calculate correct open/click rates for variants', async () => {
		const t = convexTest(schema, modules);
		let campaignId: Id<'campaigns'>;

		await t.run(async (ctx) => {
			campaignId = await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					isABTest: true,
					abTestConfig: {
						testType: 'subject',
						variantBSubject: 'Alt Subject',
						splitPercentage: 50,
						winnerCriteria: 'open_rate',
					},
					abTestStatus: 'testing',
				})
			);

			const contactId = await ctx.db.insert('contacts', createTestContact());

			// Variant A: 4 delivered — 3 opened (incl. 1 clicked), 1 clicked.
			// Uses realistic lifecycle timestamps (the lifecycle always stamps
			// deliveredAt/openedAt/clickedAt alongside status); stats are
			// counted by timestamp, with "ever delivered" as the rate
			// denominator (consistent with the main campaign report).
			for (const status of ['delivered', 'opened', 'opened', 'clicked'] as const) {
				await ctx.db.insert(
					'emailSends',
					createTestEmailSendWithHistory(status, {
						campaignId,
						contactId,
						abVariant: 'A',
					})
				);
			}

			// Variant B: 4 delivered — 3 opened (incl. 2 clicked), 2 clicked.
			for (const status of ['delivered', 'opened', 'clicked', 'clicked'] as const) {
				await ctx.db.insert(
					'emailSends',
					createTestEmailSendWithHistory(status, {
						campaignId,
						contactId,
						abVariant: 'B',
					})
				);
			}
		});

		const stats = await t.query(api.campaigns.abTest.getABTestStats, {
			campaignId: campaignId!,
		});

		expect(stats).toBeDefined();

		// Variant A: 4 total, opened/clicked = 3 (2 opened + 1 clicked), clicked = 1
		expect(stats!.variantA.sent).toBe(4);
		expect(stats!.variantA.opened).toBe(3); // opened + clicked count as opened
		expect(stats!.variantA.clicked).toBe(1);
		expect(stats!.variantA.openRate).toBe(75); // 3/4 * 100

		// Variant B: 4 total, opened/clicked = 3 (1 opened + 2 clicked), clicked = 2
		expect(stats!.variantB.sent).toBe(4);
		expect(stats!.variantB.opened).toBe(3); // opened + clicked
		expect(stats!.variantB.clicked).toBe(2);
		expect(stats!.variantB.openRate).toBe(75); // 3/4 * 100
		expect(stats!.variantB.clickRate).toBe(50); // 2/4 * 100
	});

	it('should handle missing abTestConfig gracefully', async () => {
		const t = convexTest(schema, modules);
		let campaignId: Id<'campaigns'>;

		await t.run(async (ctx) => {
			campaignId = await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					isABTest: true,
					abTestConfig: undefined,
					abTestStatus: 'testing',
				})
			);
		});

		const stats = await t.query(api.campaigns.abTest.getABTestStats, {
			campaignId: campaignId!,
		});

		expect(stats).toBeDefined();
		expect(stats!.config).toBeNull();
	});

	it('should include winner info when available', async () => {
		const t = convexTest(schema, modules);
		let campaignId: Id<'campaigns'>;
		const winnerTime = Date.now();

		await t.run(async (ctx) => {
			campaignId = await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					isABTest: true,
					abTestConfig: {
						testType: 'subject',
						variantBSubject: 'Alt',
						splitPercentage: 30,
						winnerCriteria: 'manual',
					},
					abTestStatus: 'winner_selected',
					abWinner: 'A',
					abWinnerSelectedAt: winnerTime,
				})
			);
		});

		const stats = await t.query(api.campaigns.abTest.getABTestStats, {
			campaignId: campaignId!,
		});

		expect(stats!.status).toBe('winner_selected');
		expect(stats!.winner).toBe('A');
		expect(stats!.winnerSelectedAt).toBe(winnerTime);
	});
});

// ============ Campaign Status Pattern Tests ============

describe('campaign status transitions (data validation)', () => {
	it('campaign should preserve all fields on status update', async () => {
		const t = convexTest(schema, modules);
		let campaignId: Id<'campaigns'>;
		let topicId: Id<'topics'>;

		await t.run(async (ctx) => {
			topicId = await ctx.db.insert('topics', {
				name: 'General',
				description: '',
				isDefault: false,
				createdAt: Date.now(),
			});
			campaignId = await ctx.db.insert(
				'campaigns',
				createTestCampaign({
					name: 'My Campaign',
					fromEmail: 'test@example.com',
					fromName: 'Test Sender',
					subject: 'Hello World',
					audience: { kind: 'topic', topicId },
					status: 'sending',
				})
			);
		});

		// Status transitions go through the lifecycle module.
		await t.mutation(internal.campaigns.lifecycle.transition, {
			campaignId: campaignId!,
			input: { to: 'sent', at: Date.now() },
			userId: 'system:test',
		});

		await t.run(async (ctx) => {
			const campaign = await ctx.db.get(campaignId!);
			expect(campaign?.status).toBe('sent');
			expect(campaign?.name).toBe('My Campaign');
			expect(campaign?.fromEmail).toBe('test@example.com');
			expect(campaign?.fromName).toBe('Test Sender');
			expect(campaign?.subject).toBe('Hello World');
			expect(campaign?.audience).toEqual({ kind: 'topic', topicId: topicId! });
		});
	});
});

// ============ duplicate ============

describe('campaigns.duplicate', () => {
	const duplicate = async (overrides: (ctx: MutationCtx) => Promise<Record<string, unknown>>) => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) =>
			ctx.db.insert('campaigns', createTestCampaign({ status: 'sent', ...(await overrides(ctx)) }))
		);
		const copyId = await t.mutation(api.campaigns.campaigns.duplicate, { campaignId });
		return (await t.run(async (ctx) => ctx.db.get(copyId)))!;
	};

	it('keeps the archive choice, also when it is off', async () => {
		const archive = { archiveToken: 'token', archiveHtmlContent: '<p>Sent</p>' };
		for (const archiveEnabled of [true, false]) {
			const copy = await duplicate(async () => ({ ...archive, archiveEnabled }));
			expect(copy.archiveEnabled).toBe(archiveEnabled);
			// The page itself is the original's.
			expect(copy.archiveToken).toBeUndefined();
			expect(copy.archiveHtmlContent).toBeUndefined();
		}
		// Never chosen: the copy follows the instance default when it is sent.
		expect(await duplicate(async () => archive)).not.toHaveProperty('archiveEnabled');
	});

	it('keeps the A/B test as it was set up, without its result', async () => {
		const abTestConfig = {
			testType: 'subject' as const,
			variantBSubject: 'Alt',
			splitPercentage: 30,
			winnerCriteria: 'open_rate' as const,
			testDuration: 4,
		};
		const copy = await duplicate(async () => ({
			isABTest: true,
			abTestConfig,
			abTestStatus: 'winner_selected',
			abWinner: 'B',
			abWinnerSelectedAt: 1_000,
		}));
		expect(copy).toMatchObject({ isABTest: true, abTestConfig, abTestStatus: 'pending' });
		expect(copy.abWinner).toBeUndefined();
		expect(copy.abWinnerSelectedAt).toBeUndefined();
	});

	it('leaves out an A/B test without a setup, which no send could finish', async () => {
		expect(await duplicate(async () => ({ isABTest: true }))).not.toHaveProperty('isABTest');
	});

	it('goes to who is in the segment now, not to who was when the original was sent', async () => {
		const copy = await duplicate(async (ctx) => {
			const filters = { logic: 'AND' as const, conditions: [] };
			const segmentId = await ctx.db.insert('segments', createTestSegment({ filters }));
			return { audience: { kind: 'segment', segmentId, frozenFilters: filters } };
		});
		expect(copy.audience).toEqual({ kind: 'segment', segmentId: expect.any(String) });
	});

	it('leaves the time it goes out to be chosen again', async () => {
		const copy = await duplicate(async () => ({
			scheduledAt: 1_000,
			useRecipientTimezone: true,
			scheduledHour: 9,
			scheduledMinute: 0,
			sendTimeOptimization: { windowHours: 24, holdoutPercent: 10 },
		}));
		for (const field of ['scheduledAt', 'useRecipientTimezone', 'sendTimeOptimization']) {
			expect(copy).not.toHaveProperty(field);
		}
	});
});

// ============ getWithRelations ============

describe('campaigns.setArchiveEnabled', () => {
	it("takes a sent campaign's archive down and puts it back, on record", async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) =>
			ctx.db.insert(
				'campaigns',
				createTestCampaign({
					status: 'sent',
					updatedAt: 1_000,
					archiveToken: 'sent-token',
					archiveHtmlContent: '<p>Sent</p>',
				})
			)
		);
		const open = () =>
			t.query(internal.campaigns.archiveQueries.getCampaignByArchiveToken, {
				archiveToken: 'sent-token',
			});
		const { setArchiveEnabled } = api.campaigns.campaigns;

		expect(await open()).not.toBeNull();
		await t.mutation(setArchiveEnabled, { campaignId, archiveEnabled: false });
		expect(await open()).toBeNull();
		await t.mutation(setArchiveEnabled, { campaignId, archiveEnabled: true });
		expect(await open()).not.toBeNull();

		// The report reads `updatedAt` of a sent campaign as the end of its send.
		expect((await t.run(async (ctx) => ctx.db.get(campaignId)))?.updatedAt).toBe(1_000);
		const audits = await t.run(async (ctx) => ctx.db.query('auditLogs').collect());
		expect(audits.map((row) => [row.action, row.details])).toEqual([
			['campaign.updated', { archiveEnabled: false }],
			['campaign.updated', { archiveEnabled: true }],
		]);
	});

	it("opens the report's link while the campaign is still sending", async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) =>
			ctx.db.insert(
				'campaigns',
				createTestCampaign({
					status: 'sending',
					archiveToken: 'token',
					archiveHtmlContent: '<p>Sent</p>',
				})
			)
		);
		const open = () =>
			t.query(internal.campaigns.archiveQueries.getCampaignByArchiveToken, {
				archiveToken: 'token',
			});
		expect(await open()).toMatchObject({ html: '<p>Sent</p>' });

		// Back to draft, where the content can still change.
		await t.run(async (ctx) => ctx.db.patch(campaignId, { status: 'draft' }));
		expect(await open()).toBeNull();
	});

	it('refuses a campaign that was sent without an archive', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) =>
			ctx.db.insert('campaigns', createTestCampaign({ status: 'sent' }))
		);
		await expect(
			t.mutation(api.campaigns.campaigns.setArchiveEnabled, { campaignId, archiveEnabled: true })
		).rejects.toThrow(/not sent with a public archive/);
	});
});

describe('campaigns.getWithRelations', () => {
	it('sends the email once: not its archived copy, plain text or translations', async () => {
		const t = convexTest(schema, modules);
		const campaignId = await t.run(async (ctx) => {
			const emailTemplateId = await ctx.db.insert(
				'emailTemplates',
				createTestEmailTemplate({
					htmlContent: '<p>shown</p>',
					plainTextContent: 'unshown text',
					translations: JSON.stringify({ de: 'unshown blocks' }),
					htmlTranslations: JSON.stringify({ de: 'unshown html' }),
				})
			);
			return await ctx.db.insert(
				'campaigns',
				createTestCampaign({ emailTemplateId, archiveHtmlContent: 'unshown archive' })
			);
		});

		const campaign = await t.query(api.campaigns.campaigns.getWithRelations, { campaignId });

		expect(campaign?.emailTemplate?.htmlContent).toBe('<p>shown</p>');
		expect(JSON.stringify(campaign)).not.toContain('unshown');
	});
});

// ============ Gmail promotion ============

describe('campaigns.gmailPromotion', () => {
	const START = Date.UTC(2027, 2, 1, 8);
	const END = Date.UTC(2027, 2, 8, 22);
	const OFFER = { description: '20% off', discountCode: 'SAVE20', timeZone: 'Europe/Berlin' };

	async function setup(image: Partial<Doc<'mediaAssets'>> = {}) {
		const t = convexTest(schema, modules);
		const ids = await t.run(async (ctx) => {
			const storageId = await ctx.storage.store(new Blob(['x']));
			const asset = {
				storageId,
				filename: 'sale.png',
				mimeType: 'image/png',
				fileSize: 1,
				url: 'https://files.example.com/sale',
				width: 1200,
				height: 628,
				uploadedBy: 'test-user',
				createdAt: 1,
				updatedAt: 1,
			};
			return {
				campaignId: await ctx.db.insert('campaigns', createTestCampaign({ status: 'draft' })),
				mediaAssetId: await ctx.db.insert('mediaAssets', { ...asset, ...image }),
				logoId: await ctx.db.insert('mediaAssets', {
					...asset,
					url: 'https://files.example.com/logo',
					height: 1200,
				}),
			};
		});
		return { t, ...ids };
	}
	type Setup = Awaited<ReturnType<typeof setup>>;

	const save = ({ t, campaignId }: Setup, promotion: GmailPromotion | null) =>
		t.mutation(api.campaigns.gmailPromotion.update, { campaignId, promotion });
	const stored = ({ t, campaignId }: Setup) =>
		t.run(async (ctx) => (await ctx.db.get(campaignId))?.gmailPromotion ?? null);
	/** What the head markup says, or null without one. */
	const annotations = async ({ t, campaignId }: Setup) => {
		const markup = await t.query(internal.campaigns.gmailPromotion.getMarkup, { campaignId });
		return markup && JSON.parse(markup.replace(/^<script[^>]*>|<\/script>$/g, ''));
	};

	it('stores the trimmed fields and writes them as Google documents', async () => {
		const s = await setup();
		await s.t.run(async (ctx) => {
			await ctx.db.insert('instanceSettings', {
				createdAt: 1,
				brandKit: { logoMediaAssetId: s.logoId },
			});
		});
		await save(s, {
			...OFFER,
			description: '  20%  off ',
			startsAt: START,
			endsAt: END,
			image: { mediaAssetId: s.mediaAssetId, link: ' https://example.com/sale ' },
		});
		expect(await stored(s)).toEqual({
			...OFFER,
			startsAt: START,
			endsAt: END,
			image: { mediaAssetId: s.mediaAssetId, link: 'https://example.com/sale' },
		});
		const context = { '@context': 'http://schema.org/' };
		expect(await annotations(s)).toEqual([
			{ ...context, '@type': 'Organization', logo: 'https://files.example.com/logo' },
			{
				...context,
				'@type': 'DiscountOffer',
				description: '20% off',
				discountCode: 'SAVE20',
				availabilityStarts: '2027-03-01T09:00:00+01:00',
				availabilityEnds: '2027-03-08T23:00:00+01:00',
			},
			{
				...context,
				'@type': 'PromotionCard',
				image: 'https://files.example.com/sale',
				url: 'https://example.com/sale',
			},
		]);
	});

	it('uses the email copy of a picture some mail apps do not show', async () => {
		const s = await setup({ mimeType: 'image/webp' });
		const promotion = {
			timeZone: 'UTC',
			image: { mediaAssetId: s.mediaAssetId, link: 'https://example.com' },
		};
		await expect(save(s, promotion)).rejects.toThrow(/PNG or JPEG/);
		await s.t.run(async (ctx) => {
			const { storageId } = (await ctx.db.get(s.mediaAssetId))!;
			await ctx.db.patch(s.mediaAssetId, {
				emailCopy: {
					storageId,
					url: 'https://files.example.com/copy',
					mimeType: 'image/png',
					fileSize: 1,
					width: 600,
					height: 314,
				},
			});
		});
		await save(s, promotion);
		expect(await annotations(s)).toMatchObject([{ image: 'https://files.example.com/copy' }]);
	});

	it('is gone from the row and the mail once cleared', async () => {
		const s = await setup();
		await save(s, OFFER);
		await save(s, null);
		expect(await stored(s)).toBeNull();
		expect(await annotations(s)).toBeNull();
	});

	it('goes with a duplicate', async () => {
		const s = await setup();
		await save(s, OFFER);
		const copyId = await s.t.mutation(api.campaigns.campaigns.duplicate, {
			campaignId: s.campaignId,
		});
		expect(await stored({ ...s, campaignId: copyId })).toEqual(OFFER);
	});

	it('refuses what Gmail would ignore, and says what is wrong', async () => {
		const s = await setup({ height: 675 });
		await expect(save(s, { timeZone: 'UTC' })).rejects.toThrow(/Add a discount/);
		await expect(save(s, { ...OFFER, description: '{{offer}} off' })).rejects.toThrow(
			/cannot contain \{\{variables\}\}/
		);
		await expect(save(s, { ...OFFER, startsAt: END, endsAt: START })).rejects.toThrow(
			/must end after it starts/
		);
		await expect(save(s, { ...OFFER, timeZone: 'Mars/Olympus' })).rejects.toThrow(/time zone/);
		const image = { mediaAssetId: s.mediaAssetId, link: 'https://example.com' };
		await expect(save(s, { ...OFFER, image })).rejects.toThrow(/1\.91/);
		for (const link of ['https:example.com', 'https://example.com/a sale']) {
			await expect(save(s, { ...OFFER, image: { ...image, link } })).rejects.toThrow(
				/full https:\/\/ address/
			);
		}
		await s.t.run(async (ctx) => ctx.db.delete(s.mediaAssetId));
		await expect(save(s, { ...OFFER, image })).rejects.toThrow(/not in the media library/);
		expect(await stored(s)).toBeNull();
	});

	it('leaves out a picture deleted later and keeps the offer', async () => {
		const s = await setup();
		const image = { mediaAssetId: s.mediaAssetId, link: 'https://example.com' };
		await save(s, { ...OFFER, image });
		await s.t.run(async (ctx) => ctx.db.delete(s.mediaAssetId));
		expect((await annotations(s)).map((entry: { '@type': string }) => entry['@type'])).toEqual([
			'DiscountOffer',
		]);
		await s.t.run(async (ctx) =>
			ctx.db.patch(s.campaignId, { gmailPromotion: { timeZone: 'UTC', image } })
		);
		expect(await annotations(s)).toBeNull();
	});

	it('cannot change once the campaign is scheduled', async () => {
		const s = await setup();
		await s.t.run(async (ctx) => ctx.db.patch(s.campaignId, { status: 'scheduled' }));
		await expect(save(s, OFFER)).rejects.toThrow(/not in draft/);
	});
});
