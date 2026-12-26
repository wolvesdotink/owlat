/**
 * (b) The seed shadow copy goes through the IDENTICAL composer and the
 * IDENTICAL transport, carries the probe id, clears the worker's pre-dispatch
 * gates, and is EXCLUDED from analytics and reputation denominators.
 *
 * The secret is set at MODULE scope, before any `describe` body runs: vitest
 * executes describe bodies at collection time, so a `beforeAll` would be too
 * late for the composition performed there and the whole file would fail to
 * collect (which is exactly what happened in review round 1).
 */
import { convexTest } from 'convex-test';
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { buildSeedShadowEnvelope, enqueueSeedShadowCopies } from '../seedShadowCopy';
import type { CampaignEnvelopeInput } from '../seedShadowCopy';
import { isSeedShadowEnvelope } from '../workerEnvelope';
import { assertSeedShadowExclusion, buildComposeInput } from '../worker';
import { assertMarketingOneClickHeaders } from '../marketingCompliance';
import { composeForSend } from '../sendComposition';
import { SEED_PROBE_HEADER } from '@owlat/shared/seedPlacement';
import schema from '../../schema';
import { insertExternalAccountRow } from '../../mail/external/accountShared';
import { loadSeedAccounts } from '../../analytics/seedAccounts';
import { campaignEmailPool } from '../workpool';
import { SEED_PROBE_RETENTION_MS } from '../../schema/seedPlacement';
import type { Id } from '../../_generated/dataModel';

// The Workpool component is not registered in convex-test, and the worker action
// would need provider credentials. Stubbing it lets us assert exactly WHAT was
// handed to the pool, which is the "identical transport" half of the claim.
vi.mock('../workpool', () => ({
	transactionalEmailPool: { enqueueAction: vi.fn().mockResolvedValue(undefined) },
	campaignEmailPool: { enqueueAction: vi.fn().mockResolvedValue(undefined) },
}));

const PREV_SECRET = process.env['UNSUBSCRIBE_SECRET'];
process.env['UNSUBSCRIBE_SECRET'] = 'test-unsubscribe-secret';

afterAll(() => {
	if (PREV_SECRET === undefined) delete process.env['UNSUBSCRIBE_SECRET'];
	else process.env['UNSUBSCRIBE_SECRET'] = PREV_SECRET;
});

const CONTACT_ID = 'contact1' as Id<'contacts'>;
const SEND_ID = 'send1' as Id<'emailSends'>;
const CAMPAIGN_ID = 'campaign1' as Id<'campaigns'>;
const PROBE_REF = 'probe1' as Id<'seedPlacementProbes'>;
const PROBE_ID = 'sp_a1b2c3d4e5f60718293a4b';
const SEED_ADDRESS = 'owlat.seed.01@gmail.example';

// A real campaign envelope. The template carries no personalization tokens so
// the byte-identity assertions below compare composition, not substitution.
const realSend: CampaignEnvelopeInput = {
	kind: 'campaign',
	deliveryDomain: 'production',
	to: 'jane@example.com',
	from: 'news@org.example',
	replyTo: 'hello@org.example',
	providerType: 'mta',
	ipPool: 'marketing',
	template: {
		subject: 'March newsletter',
		htmlContent: '<p>Hello there <a href="https://org.example/read">read</a></p>',
	},
	contactInfo: {
		contactId: CONTACT_ID,
		email: 'jane@example.com',
		firstName: 'Jane',
		lastName: 'Doe',
	},
	audienceType: 'topic',
	emailSendId: SEND_ID,
	campaignId: CAMPAIGN_ID,
	organizationId: 'org_1',
	siteUrl: 'https://app.example',
	convexSiteUrl: 'https://convex.example',
	trackingBaseUrl: 'https://track.example',
	viewInBrowserUrl: 'https://app.example/archive/1',
	listId: '"March" <topic-1.org.example>',
	footerLanguage: 'de',
	senderAddress: 'Org GmbH\n1 Example Street',
	gmailPromotionMarkup: '<script type="application/ld+json">[]</script>',
};

const shadow = buildSeedShadowEnvelope(realSend, {
	address: SEED_ADDRESS,
	probeId: PROBE_ID,
	probeRef: PROBE_REF,
});

describe('buildSeedShadowEnvelope — identical transport', () => {
	it('keeps the same kind, so it goes through the same worker and composer', () => {
		expect(shadow.kind).toBe('campaign');
	});

	it('keeps every routing field that decides HOW the mail leaves', () => {
		expect(shadow.from).toBe(realSend.from);
		expect(shadow.replyTo).toBe(realSend.replyTo);
		expect(shadow.providerType).toBe(realSend.providerType);
		expect(shadow.ipPool).toBe(realSend.ipPool);
		expect(shadow.deliveryDomain).toBe(realSend.deliveryDomain);
	});

	it('carries the Gmail promotion a subscriber gets', () => {
		for (const envelope of [realSend, shadow]) {
			expect(buildComposeInput(envelope)).toMatchObject({
				gmailPromotionMarkup: realSend.gmailPromotionMarkup,
			});
		}
	});

	it('addresses the seed mailbox and nobody else', () => {
		expect(shadow.to).toBe(SEED_ADDRESS);
		expect(shadow.contactInfo.email).toBe(SEED_ADDRESS);
	});

	it('never mutates the real envelope', () => {
		expect(realSend.to).toBe('jane@example.com');
		expect(realSend.seedProbeId).toBeUndefined();
	});

	it('reaches the wire as the probe header, and only on the shadow copy', () => {
		const shadowHeaders = composeForSend(buildComposeInput(shadow)).headers;
		const realHeaders = composeForSend(buildComposeInput(realSend)).headers;
		expect(shadowHeaders[SEED_PROBE_HEADER]).toBe(PROBE_ID);
		expect(realHeaders[SEED_PROBE_HEADER]).toBeUndefined();
	});

	it('is recognisable as a shadow copy; a real send never is', () => {
		expect(isSeedShadowEnvelope(shadow)).toBe(true);
		expect(isSeedShadowEnvelope(realSend)).toBe(false);
	});
});

describe('shadow composition is identical apart from the probe header', () => {
	const shadowOut = composeForSend(buildComposeInput(shadow));
	const realOut = composeForSend(buildComposeInput(realSend));

	it('produces the same subject, html and plain-text alternative', () => {
		expect(shadowOut.subject).toBe(realOut.subject);
		expect(shadowOut.html).toBe(realOut.html);
		// The text part spells out the footer links, so it differs from the real
		// send in exactly the footer hrefs the html footer differs in (a probe
		// points both links at its one probe target).
		const withoutFooterUrls = (out: typeof realOut) =>
			out.text
				.replaceAll(out.transformConfig?.unsubscribeUrl ?? '', '<footer link>')
				.replaceAll(out.transformConfig?.preferenceUrl ?? '', '<footer link>');
		expect(withoutFooterUrls(shadowOut)).toBe(withoutFooterUrls(realOut));
		expect(withoutFooterUrls(realOut)).toContain('Abmelden: <footer link>');
	});

	it('produces the same bulk-mail and list headers', () => {
		expect(shadowOut.headers['Precedence']).toBe(realOut.headers['Precedence']);
		expect(shadowOut.headers['Auto-Submitted']).toBe(realOut.headers['Auto-Submitted']);
		expect(shadowOut.headers['List-Id']).toBe(realOut.headers['List-Id']);
		expect(shadowOut.headers['Feedback-ID']).toBe(realOut.headers['Feedback-ID']);
	});

	it('carries the SAME one-click contract, differing only in the token target', () => {
		expect(shadowOut.headers['List-Unsubscribe-Post']).toBe(
			realOut.headers['List-Unsubscribe-Post']
		);
		// A probe's target is probe-scoped: a real subscriber's one-click token
		// must never land in an operator mailbox.
		expect(shadowOut.headers['List-Unsubscribe']).not.toBe(realOut.headers['List-Unsubscribe']);
		expect(shadowOut.headers['List-Unsubscribe']).toContain('/unsub/probe/');
	});

	it('adds exactly one header and re-targets exactly one', () => {
		const differing = new Set<string>();
		for (const key of new Set([
			...Object.keys(shadowOut.headers),
			...Object.keys(realOut.headers),
		])) {
			if (shadowOut.headers[key] !== realOut.headers[key]) differing.add(key);
		}
		expect([...differing].sort()).toEqual(['List-Unsubscribe', SEED_PROBE_HEADER]);
	});

	it('carries the same wire features a filter weighs: pixel and wrapped links', () => {
		expect(shadowOut.transformConfig?.trackingPixelUrl).toBeDefined();
		expect(shadowOut.transformConfig?.trackedLinkBase).toBeDefined();
		expect(realOut.transformConfig?.trackingPixelUrl).toBeDefined();
	});

	it('renders the IN-BODY unsubscribe footer too, re-keyed to the probe', () => {
		// The footer is a feature filters weigh heavily, and dropping it from the
		// one message whose filtering we are measuring would measure something
		// else. `siteUrl` is contact-scoped, so the probe's footer is minted from
		// its own namespaced one-click token instead.
		const real = realOut.transformConfig;
		const probe = shadowOut.transformConfig;
		expect(real?.unsubscribeUrl).toBeDefined();
		expect(real?.preferenceUrl).toBeDefined();
		// Present, so the footer renders — the whole point.
		expect(probe?.unsubscribeUrl).toBeDefined();
		expect(probe?.preferenceUrl).toBeDefined();
		// Probe-scoped, so a subscriber's token can never land in a seed mailbox
		// and the probe's link can never resolve to a contact.
		expect(probe?.unsubscribeUrl).toContain('/unsub/probe/');
		expect(probe?.preferenceUrl).toContain('/unsub/probe/');
		expect(probe?.unsubscribeUrl).not.toBe(real?.unsubscribeUrl);
		expect(probe?.unsubscribeUrl).not.toContain(CONTACT_ID);
		expect(probe?.preferenceUrl).not.toContain(CONTACT_ID);
	});

	it('renders the same footer language and sender address as the real send', () => {
		expect(shadowOut.transformConfig?.footerLanguage).toBe('de');
		expect(shadowOut.transformConfig?.senderAddress).toBe('Org GmbH\n1 Example Street');
		expect(realOut.transformConfig?.footerLanguage).toBe('de');
		expect(realOut.transformConfig?.senderAddress).toBe('Org GmbH\n1 Example Street');
	});

	it('renders the footer for a SEGMENT campaign too, on both arms', () => {
		// Every campaign gets the footer, so a segment probe must carry it for
		// the same reason a topic probe does.
		const segmentReal: CampaignEnvelopeInput = { ...realSend, audienceType: 'segment' };
		const segmentShadow = buildSeedShadowEnvelope(segmentReal, {
			address: SEED_ADDRESS,
			probeId: PROBE_ID,
			probeRef: PROBE_REF,
		});
		const probe = composeForSend(buildComposeInput(segmentShadow)).transformConfig;
		const real = composeForSend(buildComposeInput(segmentReal)).transformConfig;
		expect(real?.unsubscribeUrl).toContain('https://app.example/unsubscribe?token=');
		expect(probe?.unsubscribeUrl).toContain('/unsub/probe/');
		expect(probe?.preferenceUrl).toContain('/unsub/probe/');
	});
});

/** (b) A probe must clear the pre-dispatch gates that throw on a malformed envelope. */
describe('dispatch path — the probe clears every pre-dispatch gate', () => {
	it('passes the marketing one-click assertion the campaign worker applies', () => {
		const composed = composeForSend(buildComposeInput(shadow));
		expect(() => assertMarketingOneClickHeaders('marketing', composed.headers)).not.toThrow();
	});

	it('passes the seed-shadow exclusion invariant, as does a real send', () => {
		expect(() => assertSeedShadowExclusion(shadow)).not.toThrow();
		expect(() => assertSeedShadowExclusion(realSend)).not.toThrow();
	});

	it('carries a durable dispatch reference, so the governed boundary accepts it', () => {
		// `governedDispatch` refuses a dispatch with no durable reference. The
		// probe supplies its ledger row instead of a Send.
		expect(shadow.seedProbeRef).toBe(PROBE_REF);
		expect(shadow.emailSendId).toBeUndefined();
	});

	it('rejects an envelope that would be both a probe and a countable Send', () => {
		expect(() => assertSeedShadowExclusion({ ...shadow, emailSendId: SEND_ID })).toThrow(
			/must not carry a countable Send/
		);
		expect(() =>
			assertSeedShadowExclusion({
				...shadow,
				contactInfo: { email: SEED_ADDRESS, contactId: CONTACT_ID },
			})
		).toThrow(/must not carry a countable Send/);
	});

	it('rejects a probe envelope with no ledger reference', () => {
		const orphan: CampaignEnvelopeInput = { ...shadow };
		delete orphan.seedProbeRef;
		expect(() => assertSeedShadowExclusion(orphan)).toThrow(/probe ledger reference/);
	});
});

/** (b) EXCLUDED from analytics denominators AND reputation denominators. */
describe('denominator exclusion — a shadow copy is not a Send', () => {
	it('carries no emailSendId, so no emailSends row and no sendRef exist for it', () => {
		expect(shadow.emailSendId).toBeUndefined();
	});

	it('carries no contactId, so no contact-scoped URL or activity can attach', () => {
		expect(shadow.contactInfo.contactId).toBeUndefined();
	});

	it('tracks under the opaque probe id, never under a countable Send id', () => {
		const composed = composeForSend(buildComposeInput(shadow));
		expect(composed.transformConfig?.trackingPixelUrl).toContain(PROBE_ID);
		expect(composed.transformConfig?.trackingPixelUrl).not.toContain(SEND_ID);
		expect(composed.transformConfig?.trackedLinkBase?.emailSendId).toBe(PROBE_ID);
	});

	it('drops the contact-scoped footer and archive URLs', () => {
		expect(shadow.siteUrl).toBeUndefined();
		expect(shadow.viewInBrowserUrl).toBeUndefined();
	});

	it('keeps the campaign attribution needed for Feedback-ID without becoming countable', () => {
		expect(shadow.campaignId).toBe(CAMPAIGN_ID);
		expect(shadow.emailSendId).toBeUndefined();
	});
});

// ── (b) THE EMISSION HALF: probes with seeds actually PRESENT ──────────────
//
// Everything above proves the shadow envelope is right. This proves the module
// that produces it does: one ledger row and one pool item per seed, the
// (org, campaign, variant) idempotency that stops the campaign walker minting a
// duplicate probe set on every page, and the denominator exclusion asserted
// against the SHIPPED counters rather than by construction alone.

const rootGlob = import.meta.glob('../../**/*.*s');
const deliveryGlob = Object.fromEntries(
	Object.entries(import.meta.glob('../**/*.*s')).map(([path, module]) => [
		path.replace(/^\.\.\//, '../../delivery/'),
		module,
	])
);
const modules = { ...rootGlob, ...deliveryGlob };

const NOW = 1_800_000_000_000;
const ORG = 'org_seed_emission';

const GMAIL_SEED_ADDRESS = 'owlat.seed.gmail@gmail.example';
const MICROSOFT_SEED_ADDRESS = 'owlat.seed.ms@outlook.example';

const SEEDS = [
	{ address: GMAIL_SEED_ADDRESS, provider: 'gmail' as const, login: 'seed-g' },
	{ address: MICROSOFT_SEED_ADDRESS, provider: 'microsoft' as const, login: 'seed-m' },
];

async function connectSeeds(t: ReturnType<typeof convexTest>): Promise<void> {
	await t.run(async (ctx) => {
		for (const seed of SEEDS) {
			const [, domain] = seed.address.split('@');
			const mailboxId = await ctx.db.insert('mailboxes', {
				userId: 'user_1',
				organizationId: ORG,
				address: seed.address,
				domain: domain ?? 'example',
				kind: 'external' as const,
				status: 'active' as const,
				usedBytes: 0,
				uidValidity: NOW,
				createdAt: NOW,
				updatedAt: NOW,
			});
			await insertExternalAccountRow(ctx, {
				userId: 'user_1',
				organizationId: ORG,
				mailboxId,
				address: seed.address,
				seed: { seedProvider: seed.provider },
				fields: {
					imapHost: 'imap.example',
					imapPort: 993,
					isImapSecure: true,
					smtpHost: 'smtp.example',
					smtpPort: 587,
					isSmtpSecure: false,
					imapUsername: seed.login,
					authMethod: 'password' as const,
					secretCiphertext: 'ct',
					secretIv: 'iv',
					secretAuthTag: 'tag',
					secretEnvelopeVersion: 1,
				},
				now: NOW,
			});
		}
	});
}

async function makeCampaign(t: ReturnType<typeof convexTest>): Promise<Id<'campaigns'>> {
	return t.run(async (ctx) =>
		ctx.db.insert('campaigns', {
			name: 'March',
			subject: 'March newsletter',
			status: 'sending' as const,
			createdAt: NOW,
			updatedAt: NOW,
		})
	);
}

describe('enqueueSeedShadowCopies — with seed mailboxes present', () => {
	beforeEach(() => {
		vi.mocked(campaignEmailPool.enqueueAction).mockClear();
	});

	it('writes one ledger row per seed with the full cell key', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		const campaignId = await makeCampaign(t);

		const outcome = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				abVariant: 'A',
				base: { ...realSend, campaignId, organizationId: ORG },
				now: NOW,
			})
		);
		expect(outcome).toEqual({ enqueued: 2 });

		const rows = await t.run(async (ctx) => ctx.db.query('seedPlacementProbes').collect());
		expect(rows).toHaveLength(2);
		expect(rows.map((r) => r.provider).sort()).toEqual(['gmail', 'microsoft']);
		for (const row of rows) {
			expect(row.organizationId).toBe(ORG);
			expect(row.stream).toBe('campaign');
			expect(row.campaignId).toBe(campaignId);
			expect(row.abVariant).toBe('A');
			expect(row.sentAt).toBe(NOW);
			expect(row.expiresAt).toBe(NOW + SEED_PROBE_RETENTION_MS);
			// Not dispatched yet — the worker stamps that, and nothing may read a
			// probe as MISSING before it does.
			expect(row.dispatchedAt).toBeUndefined();
			expect(row.placement).toBeUndefined();
		}
	});

	it('enqueues one worker action per seed carrying the cloned envelope', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		const campaignId = await makeCampaign(t);
		await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				base: { ...realSend, campaignId, organizationId: ORG },
				now: NOW,
			})
		);

		const enqueueAction = vi.mocked(campaignEmailPool.enqueueAction);
		expect(enqueueAction).toHaveBeenCalledTimes(2);
		const rows = await t.run(async (ctx) => ctx.db.query('seedPlacementProbes').collect());
		const probeIds = new Set(rows.map((r) => r.probeId));

		for (const call of enqueueAction.mock.calls) {
			const envelope = call[2]?.['envelopeInput'] as CampaignEnvelopeInput;
			// IDENTICAL transport: same routing fields as the real send.
			expect(envelope.from).toBe(realSend.from);
			expect(envelope.providerType).toBe(realSend.providerType);
			expect(envelope.ipPool).toBe(realSend.ipPool);
			expect(envelope.template).toEqual(realSend.template);
			// Addressed to a seed, tagged with its probe, and NOT countable.
			expect(SEEDS.map((s) => s.address)).toContain(envelope.to);
			expect(probeIds.has(envelope.seedProbeId ?? '')).toBe(true);
			expect(envelope.seedProbeRef).toBeDefined();
			expect(envelope.emailSendId).toBeUndefined();
			expect(envelope.contactInfo.contactId).toBeUndefined();
			// No `onComplete`: there is no Send lifecycle to complete.
			expect(call[3]).toBeUndefined();
		}
	});

	it('is idempotent per (org, campaign, variant) across the walker pages', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		const campaignId = await makeCampaign(t);
		const base = { ...realSend, campaignId, organizationId: ORG };

		const first = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				abVariant: 'A',
				base,
				now: NOW,
			})
		);
		const second = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				abVariant: 'A',
				base,
				now: NOW + 1_000,
			})
		);
		expect(first).toEqual({ enqueued: 2 });
		expect(second).toEqual({ enqueued: 0 });
		expect(vi.mocked(campaignEmailPool.enqueueAction)).toHaveBeenCalledTimes(2);
		const rows = await t.run(async (ctx) => ctx.db.query('seedPlacementProbes').collect());
		expect(rows).toHaveLength(2);
	});

	it('gives the OTHER A/B arm its own probe set — they are different messages', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		const campaignId = await makeCampaign(t);
		const base = { ...realSend, campaignId, organizationId: ORG };

		await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				abVariant: 'A',
				base,
				now: NOW,
			})
		);
		const armB = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				abVariant: 'B',
				base,
				now: NOW,
			})
		);
		expect(armB).toEqual({ enqueued: 2 });
		const rows = await t.run(async (ctx) => ctx.db.query('seedPlacementProbes').collect());
		expect(rows.filter((r) => r.abVariant === 'A')).toHaveLength(2);
		expect(rows.filter((r) => r.abVariant === 'B')).toHaveLength(2);
	});

	it('does not answer "no probe set yet" once a campaign has many probe rows', async () => {
		// An idempotency lookup that reads a bounded page plus a linear scan would,
		// past the bound, silently mint a duplicate set on every page.
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		const campaignId = await makeCampaign(t);
		await t.run(async (ctx) => {
			const account = await ctx.db.query('externalMailAccounts').first();
			if (!account) throw new Error('fixture missing');
			for (let i = 0; i < 250; i += 1) {
				await ctx.db.insert('seedPlacementProbes', {
					organizationId: ORG,
					probeId: `sp_pad${String(i).padStart(19, '0')}`,
					accountId: account._id,
					provider: 'gmail' as const,
					stream: 'campaign' as const,
					campaignId,
					abVariant: 'B' as const,
					sentAt: NOW - i,
					expiresAt: NOW + SEED_PROBE_RETENTION_MS,
				});
			}
		});

		const outcome = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				abVariant: 'B',
				base: { ...realSend, campaignId, organizationId: ORG },
				now: NOW,
			})
		);
		expect(outcome).toEqual({ enqueued: 0 });
		expect(vi.mocked(campaignEmailPool.enqueueAction)).not.toHaveBeenCalled();
	});

	/**
	 * (b) The denominator exclusion against the SHIPPED counters. A probe must
	 * leave no trace in the campaign stat shards or in `sendingReputation` — the
	 * two places a real Send is counted.
	 */
	it('writes no campaign stat shard and no sendingReputation event', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		const campaignId = await makeCampaign(t);
		await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				base: { ...realSend, campaignId, organizationId: ORG },
				now: NOW,
			})
		);

		const counted = await t.run(async (ctx) => ({
			shards: await ctx.db.query('campaignStatShards').collect(),
			reputation: await ctx.db.query('sendingReputation').collect(),
			sends: await ctx.db.query('emailSends').collect(),
			transactional: await ctx.db.query('transactionalSends').collect(),
		}));
		expect(counted.shards).toEqual([]);
		expect(counted.reputation).toEqual([]);
		expect(counted.sends).toEqual([]);
		expect(counted.transactional).toEqual([]);
	});
});

/**
 * A seed is only worth MAILING if the poller will walk it.
 *
 * `auth_error` is a seed whose credentials the operator has to re-enter. It
 * still counts against the per-org connect cap and still appears in the
 * roll-up's denominator — it is a seed they own, not one they removed — but the
 * poller deliberately skips it (`CONNECTABLE_ACCOUNT_STATUSES`). Mailing it
 * would burn real volume against the warming cap and the IP on a message
 * nothing can ever observe, and leave an unclassified ledger row sitting for
 * the whole 90-day retention.
 */
describe('enqueueSeedShadowCopies — a seed the poller will never walk', () => {
	beforeEach(() => {
		vi.mocked(campaignEmailPool.enqueueAction).mockClear();
	});

	async function setSeedStatus(
		t: ReturnType<typeof convexTest>,
		address: string,
		status: 'connected' | 'auth_error' | 'disconnected'
	): Promise<void> {
		await t.run(async (ctx) => {
			const accounts = await ctx.db.query('externalMailAccounts').collect();
			for (const account of accounts) {
				const mailbox = await ctx.db.get(account.mailboxId);
				if (mailbox?.address === address) {
					await ctx.db.patch(account._id, { status, updatedAt: NOW });
				}
			}
		});
	}

	it('sends no shadow copy to a seed in auth_error', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		await setSeedStatus(t, GMAIL_SEED_ADDRESS, 'auth_error');
		const campaignId = await makeCampaign(t);

		const outcome = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				base: { ...realSend, campaignId, organizationId: ORG },
				now: NOW,
			})
		);

		expect(outcome).toEqual({ enqueued: 1 });
		const probes = await t.run(async (ctx) => ctx.db.query('seedPlacementProbes').collect());
		expect(probes).toHaveLength(1);
		expect(vi.mocked(campaignEmailPool.enqueueAction)).toHaveBeenCalledTimes(1);
		// And the one that did go out is the CONNECTABLE seed, not the broken one.
		const recipients = vi.mocked(campaignEmailPool.enqueueAction).mock.calls.map((call) => {
			const envelope = call[2]?.['envelopeInput'] as CampaignEnvelopeInput | undefined;
			return envelope?.to;
		});
		expect(recipients).toEqual([MICROSOFT_SEED_ADDRESS]);
	});

	it('sends no shadow copy to a disconnected seed either', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		for (const seed of SEEDS) await setSeedStatus(t, seed.address, 'disconnected');
		const campaignId = await makeCampaign(t);

		const outcome = await t.run(async (ctx) =>
			enqueueSeedShadowCopies(ctx, {
				organizationId: ORG,
				campaignId,
				base: { ...realSend, campaignId, organizationId: ORG },
				now: NOW,
			})
		);

		expect(outcome).toEqual({ enqueued: 0 });
		expect(vi.mocked(campaignEmailPool.enqueueAction)).not.toHaveBeenCalled();
	});

	it('an auth_error seed still counts in the roll-up denominator — it is one the operator owns', async () => {
		const t = convexTest(schema, modules);
		await connectSeeds(t);
		await setSeedStatus(t, GMAIL_SEED_ADDRESS, 'auth_error');

		const live = await t.run(async (ctx) => loadSeedAccounts(ctx.db, ORG, NOW));
		expect(live).toHaveLength(2);
		const connectable = await t.run(async (ctx) =>
			loadSeedAccounts(ctx.db, ORG, NOW, 'connectable')
		);
		expect(connectable.map((a) => a.address)).toEqual([MICROSOFT_SEED_ADDRESS]);
	});
});
