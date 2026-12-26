/**
 * Daily brief delivered as an email (idea 29).
 *
 * Three things are worth pinning:
 *   - the schedule is the USER's local clock, and it is at-most-once per local
 *     day, so a double cron tick or a retry cannot mail two briefs;
 *   - the delivered brief lands in the owner's own inbox as a real message with
 *     a deep link per item; and
 *   - the ANTI-LOOP guard holds: the brief the deployment mailed never becomes
 *     an item in the next brief.
 */

import { convexTest, type TestConvex } from 'convex-test';
import { afterEach, describe, it, expect, vi } from 'vitest';
import type * as brandKit from '@owlat/shared/brandKit';
import { resolveBrandKitDesign } from '@owlat/shared/brandKit';
import { contrastRatio, parseCssColor } from '@owlat/shared/cssColor';
import schema from '../../schema';
import type { Id } from '../../_generated/dataModel';
import { internal } from '../../_generated/api';
import {
	DELIVERY_WINDOW_MINUTES,
	isBriefDue,
	localDayIndex,
	localMinuteOfDay,
} from '../briefEmail';
import { briefEmailTheme } from '../briefEmailTheme';
import { openStoredInlineBody } from '../../lib/messageBodyStore';
import { modules, seedMailbox, seedFolder, seedMessage } from './helpers.testlib';

vi.mock('../../lib/sessionOrganization', async () => {
	const actual = await vi.importActual('../../lib/sessionOrganization');
	return {
		...actual,
		getBetterAuthSessionWithRole: vi.fn(async () => ({
			userId: 'user-A',
			role: 'owner',
			activeOrganizationId: 'org-1',
		})),
	};
});

vi.mock('@owlat/shared/brandKit', async (importActual) => {
	const actual = await importActual<typeof brandKit>();
	return { ...actual, resolveBrandKitDesign: vi.fn(actual.resolveBrandKitDesign) };
});

/** 2026-03-01T06:00:00Z. */
const UTC_0600 = Date.UTC(2026, 2, 1, 6, 0, 0);

describe('local clock arithmetic', () => {
	it('reads the minute of day in the user timezone, not the server one', () => {
		// Berlin (+60): 06:00Z is 07:00 local.
		expect(localMinuteOfDay(UTC_0600, 60)).toBe(7 * 60);
		// Los Angeles (-480): the same instant is the PREVIOUS day, 22:00 local.
		expect(localMinuteOfDay(UTC_0600, -480)).toBe(22 * 60);
		expect(localDayIndex(UTC_0600, -480)).toBe(localDayIndex(UTC_0600, 60) - 1);
	});
});

describe('isBriefDue', () => {
	const pref = { enabled: true, minute: 7 * 60, utcOffsetMinutes: 60 };

	it('is never due when the preference is absent or off', () => {
		expect(isBriefDue(undefined, undefined, UTC_0600)).toBe(false);
		expect(isBriefDue({ ...pref, enabled: false }, undefined, UTC_0600)).toBe(false);
	});

	it('is due once the local clock enters the window', () => {
		expect(isBriefDue(pref, undefined, UTC_0600)).toBe(true);
		// One minute before 07:00 local is not yet due.
		expect(isBriefDue(pref, undefined, UTC_0600 - 60_000)).toBe(false);
	});

	it('closes the window rather than staying due all day', () => {
		const past = UTC_0600 + DELIVERY_WINDOW_MINUTES * 60_000;
		expect(isBriefDue(pref, undefined, past)).toBe(false);
	});

	it('is at most once per LOCAL day, so a second tick in the window sends nothing', () => {
		// Delivered a minute ago, same local day.
		expect(isBriefDue(pref, UTC_0600, UTC_0600 + 60_000)).toBe(false);
		// Delivered yesterday: due again.
		expect(isBriefDue(pref, UTC_0600 - 86_400_000, UTC_0600)).toBe(true);
	});

	it('handles a window that straddles local midnight', () => {
		// 00:05 local in Berlin is 23:05Z the previous day.
		const midnightPref = { enabled: true, minute: 5, utcOffsetMinutes: 60 };
		const at = Date.UTC(2026, 2, 1, 23, 5, 0);
		expect(isBriefDue(midnightPref, undefined, at)).toBe(true);
	});
});

async function seedBriefAndPreference(
	t: TestConvex<typeof schema>,
	over: { minute?: number; lastDeliveredAt?: number } = {}
): Promise<{ mailboxId: Id<'mailboxes'>; threadId: Id<'mailThreads'> }> {
	const mailboxId = await seedMailbox(t, { userId: 'user-A' });
	await seedFolder(t, mailboxId, 'inbox');
	const messageId = await seedMessage(t, mailboxId, { subject: 'Invoice 4471' });
	const threadId = await t.run(async (ctx) => {
		const message = await ctx.db.get(messageId);
		const tid = message!.threadId;
		await ctx.db.patch(tid, { latestMessageId: messageId });
		await ctx.db.insert('mailUserSettings', {
			userId: 'user-A',
			autoAdvance: 'next',
			dailyBriefEmail: {
				enabled: true,
				minute: over.minute ?? 7 * 60,
				utcOffsetMinutes: 60,
			},
			...(over.lastDeliveredAt ? { lastDailyBriefEmailAt: over.lastDeliveredAt } : {}),
			createdAt: 1,
			updatedAt: 1,
		});
		await ctx.db.insert('mailDailyBriefs', {
			mailboxId,
			generatedAt: UTC_0600 - 3_600_000,
			items: [
				{
					kind: 'needs_reply',
					threadId: tid,
					priorityScore: 90,
					title: 'Invoice 4471 looks double-charged',
					subtitle: 'ines@brightpath.example',
				},
			],
			bundled: [],
			bundledCounts: { newsletter: 2, notification: 1, receipt: 0 },
			createdAt: UTC_0600 - 3_600_000,
		});
		return tid;
	});
	return { mailboxId, threadId };
}

describe('mail.briefEmail.listDue', () => {
	it('returns the newest brief with a deep link per item', async () => {
		const t = convexTest(schema, modules);
		await seedBriefAndPreference(t);
		const due = await t.query(internal.mail.briefEmail.listDue, { now: UTC_0600 });
		expect(due).toHaveLength(1);
		expect(due[0]?.items[0]).toMatchObject({
			title: 'Invoice 4471 looks double-charged',
		});
		expect(due[0]?.items[0]?.path).toMatch(/^\/dashboard\/postbox\/inbox\//);
		expect(due[0]?.bundledCounts).toEqual({ newsletter: 2, notification: 1, receipt: 0 });
	});

	it('returns nobody outside the window', async () => {
		const t = convexTest(schema, modules);
		await seedBriefAndPreference(t, { minute: 23 * 60 });
		expect(await t.query(internal.mail.briefEmail.listDue, { now: UTC_0600 })).toEqual([]);
	});

	it('returns nobody who already got today s brief', async () => {
		const t = convexTest(schema, modules);
		await seedBriefAndPreference(t, { lastDeliveredAt: UTC_0600 - 60_000 });
		expect(await t.query(internal.mail.briefEmail.listDue, { now: UTC_0600 })).toEqual([]);
	});

	it('sends nothing when no brief has been built yet', async () => {
		const t = convexTest(schema, modules);
		const mailboxId = await seedMailbox(t, { userId: 'user-A' });
		await seedFolder(t, mailboxId, 'inbox');
		await t.run(async (ctx) => {
			await ctx.db.insert('mailUserSettings', {
				userId: 'user-A',
				autoAdvance: 'next',
				dailyBriefEmail: { enabled: true, minute: 7 * 60, utcOffsetMinutes: 60 },
				createdAt: 1,
				updatedAt: 1,
			});
		});
		expect(await t.query(internal.mail.briefEmail.listDue, { now: UTC_0600 })).toEqual([]);
	});
});

describe('mail.briefEmail.deliverBriefEmail', () => {
	async function deliver(
		t: TestConvex<typeof schema>,
		mailboxId: Id<'mailboxes'>,
		over: { listedAt?: number; messageId?: string } = {}
	) {
		const rawStorageId = await t.run(async (ctx) => ctx.storage.store(new Blob(['raw'])));
		return t.mutation(internal.mail.briefEmail.deliverBriefEmail, {
			userId: 'user-A',
			...(over.listedAt !== undefined ? { listedAt: over.listedAt } : {}),
			mailboxId,
			rawStorageId,
			rawSize: 3,
			messageId: over.messageId ?? 'brief-1@owlat.test',
			subject: 'Your daily brief — 1 thing needs you',
			bodyText: 'What needs you today',
			bodyHtml: '<p>What needs you today</p>',
			snippet: 'What needs you today',
		});
	}

	it('files the brief into the owner s own inbox, unread', async () => {
		const t = convexTest(schema, modules);
		const { mailboxId } = await seedBriefAndPreference(t);
		expect(await deliver(t, mailboxId)).toEqual({ delivered: true });

		const delivered = await t.run(async (ctx) =>
			ctx.db
				.query('mailMessages')
				.withIndex('by_rfc822_message_id', (q) => q.eq('rfc822MessageId', 'brief-1@owlat.test'))
				.first()
		);
		expect(delivered?.mailboxId).toBe(mailboxId);
		expect(delivered?.flagSeen).toBe(false);
	});

	it('stamps the delivery so the next tick does not send a second copy', async () => {
		const t = convexTest(schema, modules);
		const { mailboxId } = await seedBriefAndPreference(t);
		await deliver(t, mailboxId);
		const settings = await t.run(async (ctx) =>
			ctx.db
				.query('mailUserSettings')
				.withIndex('by_user', (q) => q.eq('userId', 'user-A'))
				.first()
		);
		expect(settings?.lastDailyBriefEmailAt).toBeGreaterThan(0);
		expect(isBriefDue(settings?.dailyBriefEmail, settings?.lastDailyBriefEmailAt, Date.now())).toBe(
			false
		);
	});

	it('files nothing for a pass that listed the brief before another pass delivered it', async () => {
		const t = convexTest(schema, modules);
		const { mailboxId } = await seedBriefAndPreference(t);
		const listedAt = Date.now();
		expect(await deliver(t, mailboxId, { listedAt })).toEqual({ delivered: true });

		// An overlapping pass listed the same brief at the same time and renders it late.
		expect(await deliver(t, mailboxId, { listedAt, messageId: 'brief-2@owlat.test' })).toEqual({
			delivered: false,
		});
		const second = await t.run(async (ctx) =>
			ctx.db
				.query('mailMessages')
				.withIndex('by_rfc822_message_id', (q) => q.eq('rfc822MessageId', 'brief-2@owlat.test'))
				.first()
		);
		expect(second).toBeNull();
	});

	it('marks its thread so the brief never re-enters the next brief', async () => {
		const t = convexTest(schema, modules);
		const { mailboxId } = await seedBriefAndPreference(t);
		await deliver(t, mailboxId);

		const briefThread = await t.run(async (ctx) => {
			const delivered = await ctx.db
				.query('mailMessages')
				.withIndex('by_rfc822_message_id', (q) => q.eq('rfc822MessageId', 'brief-1@owlat.test'))
				.first();
			return ctx.db.get(delivered!.threadId);
		});
		expect(briefThread?.isSelfDeliveredBrief).toBe(true);

		// And the builder skips it: give the brief's own thread every signal that
		// would normally make it an item, then rebuild.
		await t.run(async (ctx) => {
			await ctx.db.patch(briefThread!._id, {
				category: { label: 'newsletter', source: 'heuristic', classifiedAt: Date.now() },
			});
		});
		await t.mutation(internal.mail.dailyBrief.buildForMailbox, { mailboxId });
		const newest = await t.run(async (ctx) =>
			ctx.db
				.query('mailDailyBriefs')
				.withIndex('by_mailbox_and_generated', (q) => q.eq('mailboxId', mailboxId))
				.order('desc')
				.first()
		);
		expect(newest?.bundled.some((b) => b.threadId === briefThread!._id)).toBe(false);
	});
});

const contrast = (ink: string, background: string) =>
	contrastRatio(parseCssColor(ink)!, parseCssColor(background)!);

describe('briefEmailTheme', () => {
	it('keeps the colours of a brand kit that read on its background', () => {
		expect(
			briefEmailTheme({
				backgroundColor: '#fbf3e4',
				bodyTextColor: '#4a3426',
				linkColor: '#a63d2f',
				headingFontFamily: 'Georgia, serif',
			})
		).toEqual({
			backgroundColor: '#fbf3e4',
			bodyTextColor: '#4a3426',
			linkColor: '#a63d2f',
			headingFontFamily: 'Georgia, serif',
		});
	});

	it.each([
		['no theme', undefined],
		['a dark background and no brand kit', { backgroundColor: '#14213d' }],
		['a background neither default reads on', { backgroundColor: '#767676' }],
		[
			'kit colours that do not read',
			{ backgroundColor: '#111111', bodyTextColor: '#222222', linkColor: '#000080' },
		],
		[
			'kit colours that are see-through',
			{ backgroundColor: '#ffffff', bodyTextColor: '#00000033', linkColor: 'transparent' },
		],
		['colours that do not parse', { backgroundColor: 'nope', bodyTextColor: 'x', linkColor: 'y' }],
		['a see-through background', { backgroundColor: 'rgba(0, 0, 0, 0.5)' }],
		['a background only a browser reads', { backgroundColor: '#000000 !important' }],
		['a system colour behind the text', { backgroundColor: 'windowtext' }],
		[
			'system colours on a dark background',
			{ backgroundColor: '#14213d', bodyTextColor: 'canvas', linkColor: 'canvas' },
		],
	])('gives readable solid colours for %s', (_name, theme) => {
		const { backgroundColor, bodyTextColor, linkColor } = briefEmailTheme(theme);
		// The mail paints the very background the contrast was checked on.
		for (const color of [backgroundColor, bodyTextColor, linkColor])
			expect(color).toMatch(/^#[0-9a-f]{6}$/);
		expect(contrast(bodyTextColor, backgroundColor)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(linkColor, backgroundColor)).toBeGreaterThanOrEqual(4.5);
	});

	it('takes the default for a system colour, which mail apps read differently', () => {
		expect(briefEmailTheme({ backgroundColor: 'windowtext' }).backgroundColor).toBe('#ffffff');
		expect(briefEmailTheme({ bodyTextColor: 'windowtext', linkColor: 'linktext' })).toMatchObject({
			bodyTextColor: '#374151',
			linkColor: '#2563eb',
		});
	});

	it('finds a readable text colour for every shade of grey', () => {
		for (let shade = 0; shade < 256; shade += 1) {
			const backgroundColor = `#${shade.toString(16).padStart(2, '0').repeat(3)}`;
			const { bodyTextColor, linkColor } = briefEmailTheme({ backgroundColor });
			expect(contrast(bodyTextColor, backgroundColor)).toBeGreaterThanOrEqual(4.5);
			expect(contrast(linkColor, backgroundColor)).toBeGreaterThanOrEqual(4.5);
		}
	});
});

describe('the look of the delivered brief', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	async function deliveredHtml(settings: object) {
		vi.useFakeTimers({ now: UTC_0600, toFake: ['Date'] });
		const t = convexTest(schema, modules);
		await seedBriefAndPreference(t);
		await t.run(async (ctx) => {
			const row = await ctx.db.query('instanceSettings').first();
			await ctx.db.patch(row!._id, settings);
		});
		const { delivered } = await t.action(internal.mail.briefEmailActions.deliverDueBriefs, {});
		expect(delivered).toBe(1);
		return await t.run(async (ctx) => {
			const messages = await ctx.db.query('mailMessages').collect();
			const brief = messages.find((message) => message.subject.startsWith('Your daily brief'));
			return (await openStoredInlineBody(ctx.db, brief!)).html ?? '';
		});
	}

	const emailTheme = {
		primaryColor: '#a63d2f',
		fontFamily: 'Verdana, sans-serif',
		backgroundColor: '#fbf3e4',
	};

	it('takes the colours and fonts of the brand kit, and dark styles for dark mode', async () => {
		const html = await deliveredHtml({
			emailTheme,
			brandKit: {
				textColor: '#4a3426',
				linkColor: '#a63d2f',
				headingFontFamily: 'Georgia, serif',
			},
		});
		expect(html).toContain('background-color:#fbf3e4');
		expect(html).toContain('font-family:Verdana, sans-serif');
		expect(html).toContain('font-family:Georgia, serif');
		expect(html).toContain('a{color:#a63d2f}');
		// The text and link colours written on the elements are the kit's.
		const inks = [...html.matchAll(/style="[^"]*?(?<![\w-])color:([^;"]+)/g)].map((m) => m[1]);
		expect(new Set(inks)).toEqual(new Set(['#4a3426', '#a63d2f']));
		expect(html).toContain('prefers-color-scheme');
	});

	it('reads on a dark background that came without a text colour', async () => {
		const html = await deliveredHtml({ emailTheme: { ...emailTheme, backgroundColor: '#14213d' } });
		expect(html).toContain('background-color:#14213d');
		const inks = [...html.matchAll(/style="[^"]*?(?<![\w-])color:([^;"]+)/g)].map((m) => m[1]!);
		expect(inks.length).toBeGreaterThan(0);
		for (const ink of inks) expect(contrast(ink, '#14213d')).toBeGreaterThanOrEqual(4.5);
	});

	it('goes out in the default look when the theme cannot be read', async () => {
		vi.mocked(resolveBrandKitDesign).mockImplementationOnce(() => {
			throw new Error('unreadable theme');
		});
		const html = await deliveredHtml({ emailTheme });
		expect(html).toContain('background-color:#ffffff');
	});

	it('has no dark styles in a workspace that sends light mail only', async () => {
		const html = await deliveredHtml({ emailTheme, brandKit: { isLightOnly: true } });
		expect(html).not.toContain('@media (prefers-color-scheme:dark)');
		expect(html).toContain('color-scheme:light only');
	});
});
