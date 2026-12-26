/**
 * The hosted MX delivery decisions (`mail/deliveryPipeline/mailboxDecision.ts`)
 * for plain arguments and rows. The mutation is held to them by
 * `deliverToMailbox.characterization.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import sanitizeHtml from 'sanitize-html';
import { applyLinkTransparency } from '@owlat/shared/postboxLinkTransparency';
import { POSTBOX_SANITIZE_CONFIG } from '@owlat/shared/postboxSanitize';
import { splitQuotedHtml } from '@owlat/shared/quotedText';
import type { Doc, Id } from '../../_generated/dataModel';
import type { MailboxDeliveryArgs } from '../deliveryPipeline/ingestFields';
import {
	deliveredMessageInput,
	deliveryAnswer,
	filterDelivery,
	postDeliveryHookArgs,
	routeDelivery,
	targetFolderRole,
} from '../deliveryPipeline/mailboxDecision';

const mailboxId = 'mailbox-1' as Id<'mailboxes'>;
const projectsId = 'folder-projects' as Id<'mailFolders'>;
const labelId = 'label-1' as Id<'mailLabels'>;
const messageId = 'message-1' as Id<'mailMessages'>;

const args = (overrides: Partial<MailboxDeliveryArgs> = {}): MailboxDeliveryArgs => ({
	rawStorageId: 'raw-1' as Id<'_storage'>,
	rawSize: 3,
	recipientAddress: 'me@owlat.test',
	from: 'News Desk <News@Example.com>',
	to: ['me@owlat.test'],
	cc: [],
	bcc: [],
	subject: 'Weekly notes',
	textBodyInline: 'Plain notes for the week.',
	messageId: '<weekly-1@example.com>',
	receivedAt: 1_700_000_000_000,
	attachments: [],
	...overrides,
});

const filter = (actions: Array<Record<string, unknown>>): Doc<'mailFilters'> =>
	({
		_id: 'filter-1',
		_creationTime: 0,
		mailboxId,
		name: 'news',
		isEnabled: true,
		priority: 1,
		conditions: [{ field: 'from', op: 'contains', value: 'news@' }],
		actions,
		stopProcessing: false,
		createdAt: 0,
		updatedAt: 0,
	}) as unknown as Doc<'mailFilters'>;

const mailbox = { _id: mailboxId, address: 'me@owlat.test' } as Doc<'mailboxes'>;
const folder = (role?: Doc<'mailFolders'>['role']) =>
	({ _id: projectsId, mailboxId, ...(role ? { role } : {}) }) as Doc<'mailFolders'>;

describe('filterDelivery', () => {
	it('normalises the sender, scores a missing verdict and keeps a supplied one', () => {
		expect(filterDelivery(args(), [])).toMatchObject({
			fromAddress: 'news@example.com',
			spamVerdict: 'ham',
		});
		expect(filterDelivery(args({ spamScore: 3, spamVerdict: 'quarantine' }), [])).toMatchObject({
			spamScore: 3,
			spamVerdict: 'quarantine',
		});
	});

	it("reduces the mailbox's filters to the delivery outcome", () => {
		const { filter: outcome } = filterDelivery(args(), [
			filter([
				{ type: 'moveToFolder', folderId: projectsId },
				{ type: 'addLabel', labelId },
			]),
		]);
		expect(outcome).toMatchObject({
			isDiscarded: false,
			folderId: projectsId,
			labelIds: [labelId],
		});
		expect(filterDelivery(args(), [filter([{ type: 'discard' }])]).filter.isDiscarded).toBe(true);
	});
});

describe('routeDelivery and targetFolderRole', () => {
	const route = (overrides: Partial<MailboxDeliveryArgs>, filters: Doc<'mailFilters'>[] = []) =>
		routeDelivery(args(overrides), filterDelivery(args(overrides), filters), undefined);

	it('quarantines spam, infected mail and an enforced DMARC fail into spam', () => {
		for (const overrides of [
			{ spamVerdict: 'spam' as const },
			{ spamVerdict: 'quarantine' as const },
			{ virusVerdict: 'infected' as const },
			{ dmarcResult: 'fail', dmarcPolicy: 'reject' },
		]) {
			const routing = route(overrides);
			expect(routing).toMatchObject({ isQuarantined: true, isMovedByFilter: true });
			expect(targetFolderRole(routing, { status: 'auto_archive', filedTo: 'archive' })).toBe(
				'spam'
			);
		}
	});

	it.each<[string, Partial<MailboxDeliveryArgs>, boolean]>([
		['a DMARC pass', { dmarcResult: 'pass' }, false],
		[
			'an aligned DKIM pass without a DMARC record',
			{ dmarcResult: 'none', dkimResult: 'pass', dkimSigningDomain: 'mail.example.com' },
			false,
		],
		[
			"another domain's DKIM pass",
			{ dmarcResult: 'none', dkimResult: 'pass', dkimSigningDomain: 'other.example' },
			true,
		],
		['no DKIM and no DMARC record', { dmarcResult: 'none', dkimResult: 'none' }, true],
		['a DMARC fail with a policy of none', { dmarcResult: 'fail', dmarcPolicy: 'none' }, true],
	])('files an SPF hard fail beside %s', (_case, overrides, isQuarantined) => {
		expect(route({ spfResult: 'fail', ...overrides }).isQuarantined).toBe(isQuarantined);
	});

	it.each([
		{ dmarcResult: 'none' },
		{ dmarcResult: 'fail', dmarcPolicy: 'none' },
		{ dmarcResult: 'fail', dmarcPolicy: 'reject' },
	])('lets only a trusted forwarder rescue an SPF hard fail: %o', (verdicts) => {
		const arc = {
			arcCv: 'pass',
			arcSealerDomain: 'lists.example.org',
			arcAttestsOriginalPass: true,
		};
		const message = args({ spfResult: 'fail', ...verdicts, ...arc });
		const settle = (trusted: string[]) =>
			routeDelivery(message, filterDelivery(message, []), trusted);
		expect(settle(['lists.example.org'])).toMatchObject({
			isQuarantined: false,
			dmarcOverride: 'arc',
			arcSealer: 'lists.example.org',
		});
		expect(settle([])).toMatchObject({ isQuarantined: true, dmarcOverride: undefined });
	});

	it('lets no forwarder rescue a From nobody can identify', () => {
		const message = args({
			spfResult: 'fail',
			dmarcResult: 'permerror',
			arcCv: 'pass',
			arcSealerDomain: 'lists.example.org',
			arcAttestsOriginalPass: true,
		});
		expect(
			routeDelivery(message, filterDelivery(message, []), ['lists.example.org'])
		).toMatchObject({ isQuarantined: true, dmarcOverride: undefined });
	});

	it('trashes a deleted message and lets sender status file the rest', () => {
		const trashed = route({}, [filter([{ type: 'delete' }])]);
		expect(trashed).toMatchObject({ isQuarantined: false, isMovedByFilter: true });
		expect(targetFolderRole(trashed, null)).toBe('trash');
		const plain = route({});
		expect(plain.isMovedByFilter).toBe(false);
		expect(targetFolderRole(plain, null)).toBe('inbox');
		expect(targetFolderRole(plain, { status: 'auto_archive', filedTo: 'archive' })).toBe('archive');
	});

	it('counts a filter folder as moved, so sender status keeps out', () => {
		const moved = route({}, [filter([{ type: 'moveToFolder', folderId: projectsId }])]);
		expect(moved).toMatchObject({ isQuarantined: false, isMovedByFilter: true });
	});
});

describe('the insert, the hook and the answer', () => {
	const filters = [
		filter([
			{ type: 'markRead' },
			{ type: 'pinToSection', sectionName: 'News' },
			{ type: 'forward', forwardTo: 'archive@owlat.example' },
		]),
	];
	const routing = routeDelivery(args(), filterDelivery(args(), filters), undefined);

	it('writes the filter flags, the section and the hosted-path markers', () => {
		const input = deliveredMessageInput(args(), routing, {
			mailbox,
			folder: folder('inbox'),
			senderStatus: null,
			senderHeuristics: undefined,
		});
		expect(input).toMatchObject({
			flagSeen: true,
			flagFlagged: false,
			pinnedSection: 'News',
			spamVerdict: 'ham',
			countUsedBytes: true,
			inboundOrigin: 'mx',
		});
		const unread = routeDelivery(args(), filterDelivery(args(), []), undefined);
		expect(
			deliveredMessageInput(args(), unread, {
				mailbox,
				folder: folder('inbox'),
				senderStatus: { status: 'auto_archive', filedTo: 'archive' },
				senderHeuristics: undefined,
			}).flagSeen
		).toBe(true);
	});

	it('hands the hook the forward targets and defaults the headers', () => {
		expect(
			postDeliveryHookArgs(args(), routing, { mailbox, folder: folder('inbox') }, messageId)
		).toMatchObject({
			mailboxId,
			mailboxAddress: 'me@owlat.test',
			fromAddress: 'news@example.com',
			headers: {},
			filterForwardTo: ['archive@owlat.example'],
		});
	});

	it.each<[string, Partial<MailboxDeliveryArgs>, boolean]>([
		['an SPF pass without DMARC', { spfResult: 'pass', dmarcResult: 'none' }, true],
		['an SPF pass beside a DMARC fail', { spfResult: 'pass', dmarcResult: 'fail' }, true],
		['a DMARC pass for its own domain', { spfResult: 'softfail', dmarcResult: 'pass' }, true],
		[
			'a DMARC pass for another domain',
			{ returnPath: 'victim@isp.example', spfResult: 'softfail', dmarcResult: 'pass' },
			false,
		],
		['no pass at all', { spfResult: 'none', dmarcResult: 'none' }, false],
		['two failures', { spfResult: 'softfail', dmarcResult: 'fail' }, false],
		['SPF checking turned off', { dmarcResult: 'none' }, true],
	])('decides on a vacation reply to a return path with %s', (_, overrides, expected) => {
		const message = args({ returnPath: 'news@bounces.example.com', ...overrides });
		const settled = routeDelivery(message, filterDelivery(message, []), undefined);
		const target = { mailbox, folder: folder('inbox') };
		expect(postDeliveryHookArgs(message, settled, target, messageId).isAutoReplyAllowed).toBe(
			expected
		);
	});

	it('answers with the folder role and verdict only when present', () => {
		expect(deliveryAnswer(messageId, routing, folder('inbox'))).toEqual({
			messageId,
			dmarcOverride: undefined,
			folderRole: 'inbox',
			spamVerdict: 'ham',
		});
		const noVerdict = { ...routing, spamVerdict: undefined };
		expect(deliveryAnswer(messageId, noVerdict, folder())).toEqual({
			messageId,
			dmarcOverride: undefined,
		});
	});

	it('gives the same plan for the same input', () => {
		expect(routeDelivery(args(), filterDelivery(args(), filters), [])).toEqual(
			routeDelivery(args(), filterDelivery(args(), filters), [])
		);
	});
});

describe('a sender that never goes to Spam', () => {
	const trust = (op: 'equals' | 'domainIs', value: string, overrides = {}) =>
		({
			...filter([{ type: 'neverSpam' }]),
			conditions: [{ field: 'from', op, value }],
			...overrides,
		}) as Doc<'mailFilters'>;
	const NEWS = trust('equals', 'news@example.com');
	const DOMAIN = trust('domainIs', 'example.com');
	/** Marked as spam, and proven to come from example.com. */
	const spam = (overrides: Partial<MailboxDeliveryArgs> = {}) =>
		args({
			spamScore: 50,
			spamVerdict: 'spam',
			dmarcResult: 'pass',
			dkimResult: 'pass',
			dkimSigningDomain: 'example.com',
			...overrides,
		});
	const place = (message: MailboxDeliveryArgs, filters: Doc<'mailFilters'>[], arc?: string[]) =>
		targetFolderRole(routeDelivery(message, filterDelivery(message, filters), arc), null);

	it('delivers their mail to the Inbox and keeps the score', () => {
		expect(place(spam(), [])).toBe('spam');
		expect(place(spam(), [NEWS])).toBe('inbox');
		expect(place(spam(), [DOMAIN])).toBe('inbox');
		expect(filterDelivery(spam(), [NEWS])).toMatchObject({ spamScore: 50, spamVerdict: 'ham' });
	});

	it.each<[string, Partial<MailboxDeliveryArgs>]>([
		[
			'an aligned DKIM signature',
			{ dmarcResult: 'none', dkimResult: 'pass', dkimSigningDomain: 'mail.example.com' },
		],
		[
			'an aligned SPF pass',
			{
				dmarcResult: 'none',
				dkimResult: 'none',
				dkimSigningDomain: undefined,
				spfResult: 'pass',
				envelopeFromDomain: 'bounces.example.com',
			},
		],
	])('accepts %s when the domain has no DMARC record', (_case, overrides) => {
		expect(place(spam(overrides), [NEWS])).toBe('inbox');
	});

	it.each<[string, Partial<MailboxDeliveryArgs>]>([
		['no checks at all', { dmarcResult: undefined, dkimResult: undefined }],
		['a DMARC fail under a policy of none', { dmarcResult: 'fail', dmarcPolicy: 'none' }],
		['a DMARC fail under quarantine', { dmarcResult: 'fail', dmarcPolicy: 'quarantine' }],
		['a DMARC fail under reject', { dmarcResult: 'fail', dmarcPolicy: 'reject' }],
		['a DMARC record nobody could read', { dmarcResult: 'permerror' }],
		['a DMARC lookup that timed out', { dmarcResult: 'temperror' }],
		["the forger's own DKIM", { dmarcResult: 'none', dkimSigningDomain: 'evil.example' }],
		[
			"the forger's own SPF",
			{
				dmarcResult: 'none',
				dkimResult: 'none',
				spfResult: 'pass',
				envelopeFromDomain: 'evil.example',
			},
		],
		[
			'a signing domain that only ends in the same letters',
			{ dmarcResult: 'none', dkimSigningDomain: 'notexample.com' },
		],
		[
			'a DMARC pass that belongs to another From',
			{ dmarcResult: 'pass', dkimSigningDomain: 'evil.example' },
		],
	])('leaves a forged From in Spam: %s', (_case, overrides) => {
		expect(place(spam(overrides), [NEWS])).toBe('spam');
		expect(place(spam(overrides), [DOMAIN])).toBe('spam');
	});

	it("does not take a forwarder's word for the sender", () => {
		const forwarded = spam({
			dmarcResult: 'fail',
			dmarcPolicy: 'reject',
			dkimResult: 'fail',
			arcCv: 'pass',
			arcSealerDomain: 'lists.example.org',
			arcAttestsOriginalPass: true,
		});
		expect(place(forwarded, [NEWS], ['lists.example.org'])).toBe('spam');
	});

	it.each([
		['news@examp1e.com', 'examp1e.com'],
		['news@example.com.evil.example', 'evil.example'],
		['news@notexample.com', 'notexample.com'],
		['news@sub.example.com', 'sub.example.com'],
		['"news@example.com" <x@evil.example>', 'evil.example'],
	])('does not cover the lookalike or subdomain sender %s, proven or not', (from, signer) => {
		const message = spam({ from, dkimSigningDomain: signer });
		expect(place(message, [NEWS, DOMAIN])).toBe('spam');
	});

	it('covers one address without covering its neighbours', () => {
		expect(place(spam({ from: 'other@example.com' }), [NEWS])).toBe('spam');
		expect(place(spam({ from: 'other@example.com' }), [DOMAIN])).toBe('inbox');
	});

	it.each<[string, Doc<'mailFilters'>]>([
		['a shared mailbox domain', trust('domainIs', 'gmail.com')],
		[
			'part of an address',
			trust('equals', '', {
				conditions: [{ field: 'from', op: 'contains', value: '@gmail.com' }],
			}),
		],
		[
			'the display subject only',
			trust('equals', '', {
				conditions: [{ field: 'subject', op: 'contains', value: 'notes' }],
			}),
		],
		[
			'any of several, one of them not a sender',
			trust('equals', '', {
				matchType: 'any',
				conditions: [
					{ field: 'from', op: 'equals', value: 'someone@gmail.com' },
					{ field: 'subject', op: 'contains', value: 'notes' },
				],
			}),
		],
		['a switched-off filter', trust('equals', 'someone@gmail.com', { isEnabled: false })],
		['a plain-language filter', trust('equals', 'someone@gmail.com', { origin: 'plain_language' })],
	])('ignores a stored rule that names %s', (_case, rule) => {
		const message = spam({ from: 'someone@gmail.com', dkimSigningDomain: 'gmail.com' });
		expect(place(message, [rule])).toBe('spam');
	});

	it.each<[string, Partial<MailboxDeliveryArgs>]>([
		['malware', { virusVerdict: 'infected' }],
		['a quarantine verdict', { spamVerdict: 'quarantine' }],
		['a refused attachment', { isAttachmentRefused: true }],
		[
			'an attachment nobody checked',
			{ attachments: [{ filename: 'a.pdf', contentType: 'x', size: 1, partIndex: '2' }] },
		],
		[
			'a program as attachment',
			{ attachments: [{ filename: 'setup.exe', contentType: 'x', size: 1, partIndex: '2' }] },
		],
		[
			'a program that hides its extension',
			{
				attachments: [{ filename: 'invoice.pdf.exe. ', contentType: 'x', size: 1, partIndex: '2' }],
			},
		],
		[
			'a link to a phishing page',
			{ htmlBodyInline: '<a href="https://paypa1.fake.xyz/login">Open</a>' },
		],
		[
			'a link that lies about where it goes',
			{ htmlBodyInline: '<a href="https://a.evil.example">example.org</a>' },
		],
	])('never lets %s through', (_case, overrides) => {
		expect(place(spam(overrides), [NEWS, DOMAIN])).toBe('spam');
	});

	it.each([
		'<a href="https://evil.example">example.org</a>',
		'<a href="https://evil.example">example.org</a >',
		'<a href="https://evil.example">example.org',
		'<a href="https://example.com"><a href="https://evil.example">example.org</a>',
		'<!-- <a href="https://example.com"> --><a href="https://evil.example">example.org</a>',
		'<a href="https://evil.example"><img alt="a>b">example.org</a>',
		'<a href="https://example.org%2F@evil.example/">example.org</a>',
		'<a href="https://example.com%2F@evil.example/">example.org</a>',
		'<a href="https&colon;//evil.example">example&period;org</a>',
		'<a href="https://evil.example"><table><tr><td><a>example.org</a></td></tr></table></a>',
		'<a href="https://evil.example"><table><tr><td>example.org<a></a>!</td></tr></table></a>',
		'<a href="https://evil.example">example<area>.org</a>',
		'<p>Hi</p><!-- <blockquote><a href="https://evil.example">example.org</a></blockquote> -->',
		'<p>Hi</p><textarea><blockquote><a href="https://evil.example">example.org</a></blockquote>',
		...['&ensp;example.org', '&nbspexample.org', 'example&#46org', 'example&#x000002e;org'].map(
			(text) => `<a href="https://evil.example">${text}</a>`
		),
	])('holds every link that the reader marks as misleading: %s', (html) => {
		const { fresh, quoted } = splitQuotedHtml(html);
		const shown = [fresh, quoted].map((part) => sanitizeHtml(part, POSTBOX_SANITIZE_CONFIG));
		expect(applyLinkTransparency(shown.join(''))).toContain('→ evil.example');
		expect(place(spam({ htmlBodyInline: html }), [NEWS, DOMAIN])).toBe('spam');
	});

	it.each([
		'<a href="https://evil.example">exam<b>ple</b>.org</a>',
		'<a href="https://evil.example">exam<div style="display:inline">ple.org</div></a>',
		'<a href="https://evil.example"><table><tr><td><a></a>example.org</td></tr></table></a>',
		'<map><area href="https://evil.example" alt="example.org"></map>',
		'<a href="https://evil.example">Sign in</a> Please confirm your pass<sub>word</sub>',
		'<a href="https://evil.example">Sign in</a><p>Please confirm your</p><p>password</p>',
	])('holds a disguise that the marker does not show: %s', (html) => {
		expect(place(spam({ htmlBodyInline: html }), [NEWS, DOMAIN])).toBe('spam');
	});

	it.each([
		'<a href="https://partner.example">Neu.<br>Info</a>',
		'<a href="https://click.example/1">www.example.com</a> <p>See you soon</p>',
		'<p>Hi</p><blockquote><a href="https://example.org/a">www.example.org</a></blockquote>',
	])('lets an ordinary link through: %s', (html) => {
		expect(place(spam({ htmlBodyInline: html }), [NEWS])).toBe('inbox');
	});

	it('lets a checked attachment through, with or without a malware scanner', () => {
		const attachments = [{ filename: 'a.pdf', contentType: 'x', size: 1, partIndex: '2' }];
		for (const virusVerdict of ['skipped', undefined] as const) {
			const message = spam({ attachments, virusVerdict, isAttachmentRefused: false });
			expect(place(message, [NEWS])).toBe('inbox');
		}
	});

	it('loses to a block of the same sender, in any order', () => {
		const spamFolder = 'folder-spam' as Id<'mailFolders'>;
		const block = (priority: number) =>
			({
				...filter([{ type: 'moveToFolder', folderId: spamFolder }]),
				priority,
				conditions: [{ field: 'from', op: 'contains', value: 'news@example.com' }],
			}) as Doc<'mailFilters'>;
		for (const priority of [0, 500]) {
			expect(filterDelivery(spam(), [NEWS, block(priority)]).filter.folderId).toBe(spamFolder);
		}
	});

	it('leaves the other filters and a muted conversation in charge of the folder', () => {
		const move = filter([{ type: 'moveToFolder', folderId: projectsId }]);
		expect(filterDelivery(spam(), [NEWS, move]).filter.folderId).toBe(projectsId);
	});
});
