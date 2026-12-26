/**
 * What an automatic forward carries: everything the original had, or a note
 * that names what is missing. Each message goes through the real ingest, and
 * the forward is read back from the bytes the MTA was given.
 */
import type { FunctionArgs } from 'convex/server';
import type { TestConvex } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseMessage, type ParsedMessage } from '@owlat/mail-message';
import { DEFAULT_CONTENT_MAX_SIZE_KB } from '@owlat/mta-protocol/contentScreening';
import type { MtaSendContentRequest, MtaSendRequest } from '@owlat/mta-protocol/send';
import type schema from '../../schema';
import { internal } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import { isSealedBytesAtRest } from '../../lib/atRestBodies';
import { liveMailTest, seedFolder, seedMailbox, type MailboxSeed } from './helpers.testlib';
import { readScanRequest } from './scannerStub.testlib';

type Harness = TestConvex<typeof schema>;

const NOW = Date.UTC(2026, 9, 21, 8, 20);
const PDF = Buffer.from('%PDF-1.4 the contract');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

/** What the MTA was asked, and how it answers. */
let scanned: Array<{ filename: string; policy: string | null }>;
let scanAnswer: (filename: string) => object;
let uploads: MtaSendContentRequest[];
let uploadStatus: number;
let posts: MtaSendRequest[];
let postStatus: number;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date', 'setTimeout'], now: NOW });
	vi.stubEnv('MTA_API_URL', 'https://mta.test');
	vi.stubEnv('MTA_API_KEY', 'key');
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	scanned = [];
	scanAnswer = () => ({ clean: true });
	uploads = [];
	uploadStatus = 200;
	posts = [];
	postStatus = 200;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
		const { pathname } = new URL(String(url));
		if (pathname === '/scan/attachment') {
			const { filename } = readScanRequest(String(url), init);
			scanned.push({ filename, policy: new Headers(init?.headers).get('X-File-Policy') });
			return Response.json(scanAnswer(filename));
		}
		const body: unknown = JSON.parse(String(init?.body));
		if (pathname === '/send/content') {
			uploads.push(body as MtaSendContentRequest);
			return Response.json({ contentId: `c${uploads.length}` }, { status: uploadStatus });
		}
		expect(pathname).toBe('/send/postbox');
		posts.push(body as MtaSendRequest);
		return Response.json({}, { status: postStatus });
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** One MIME part; `bytes` go out as base64, a string as it is. */
function part(headers: string[], body: Buffer | string): string {
	const isText = typeof body === 'string';
	const encoded = isText ? body : body.toString('base64').replace(/.{76}/g, '$&\r\n');
	return [...headers, ...(isText ? [] : ['Content-Transfer-Encoding: base64']), '', encoded].join(
		'\r\n'
	);
}
const file = (name: string, type: string, bytes: Buffer) =>
	part([`Content-Type: ${type}`, `Content-Disposition: attachment; ${name}`], bytes);
const pdf = file('filename="contract.pdf"', 'application/pdf', PDF);
const text = (body: string) => part(['Content-Type: text/plain; charset=utf-8'], body);
const html = (body: string) => part(['Content-Type: text/html; charset=utf-8'], body);

let boundaries = 0;
function multipart(subtype: string, ...parts: string[]): string {
	const boundary = `b${++boundaries}`;
	return [
		`Content-Type: multipart/${subtype}; boundary="${boundary}"`,
		'',
		...parts.map((p) => `--${boundary}\r\n${p}`),
		`--${boundary}--`,
		'',
	].join('\r\n');
}

const TARGET = 'archive@elsewhere.example';
const hook = internal.mail.deliveryHooks.runPostDelivery;
type HookArgs = FunctionArgs<typeof hook>;

/** Scheduled hook runs that did not run here yet, earliest first. */
let done: Set<string>;
async function runNextHook(t: Harness): Promise<HookArgs | null> {
	const all = await t.run((ctx) => ctx.db.system.query('_scheduled_functions').collect());
	const [job] = all
		.filter((j) => j.name.includes('runPostDelivery') && !done.has(j._id))
		.sort((a, b) => a.scheduledTime - b.scheduledTime);
	if (!job) return null;
	done.add(job._id);
	vi.setSystemTime(Math.max(Date.now(), job.scheduledTime));
	const args = job.args[0] as HookArgs;
	await t.action(hook, args);
	return args;
}

/** Deliver a message (its MIME entity) to a mailbox that forwards to `targets`. */
async function deliver(
	t: Harness,
	entity: string,
	opts: { targets?: string[]; seed?: MailboxSeed } = {}
): Promise<Id<'mailMessages'>> {
	done = new Set();
	const mailboxId = await seedMailbox(t, opts.seed);
	for (const role of ['inbox', 'spam', 'trash'] as const) await seedFolder(t, mailboxId, role);
	await t.run(async (ctx) => {
		for (const forwardTo of opts.targets ?? [TARGET]) {
			await ctx.db.insert('mailForwarding', {
				mailboxId,
				forwardTo,
				keepLocalCopy: true,
				isEnabled: true,
				createdAt: NOW,
				updatedAt: NOW,
			});
		}
	});
	const raw = Buffer.from(
		`From: Ines <ines@example.com>\r\nTo: a@owlat.test\r\nSubject: Papers\r\nMIME-Version: 1.0\r\n${entity}`
	);
	const parsed = parseMessage(raw);
	const result = await t.action(internal.mail.delivery.ingestFromWebhook, {
		deliveryId: 'delivery-1',
		rawBytesBase64: raw.toString('base64'),
		recipientAddress: 'a@owlat.test',
		from: 'ines@example.com',
		to: ['a@owlat.test'],
		cc: [],
		bcc: [],
		returnPath: 'ines@example.com',
		subject: 'Papers',
		textBody: parsed.text,
		htmlBody: parsed.html || undefined,
		messageId: '<papers@example.com>',
		attachments: parsed.attachments.map((att, i) => ({
			filename: att.filename,
			contentType: att.contentType,
			size: att.size,
			contentId: att.contentId,
			partIndex: String(i),
		})),
	});
	if (!('messageId' in result)) throw new Error('not delivered');
	scanned = [];
	return result.messageId;
}

/** The message a post sends, from the content it names. */
function sent(post = posts[posts.length - 1]): ParsedMessage {
	const upload = uploads[Number(post!.contentId!.slice(1)) - 1]!;
	expect(upload.messageIds).toEqual([post!.messageId]);
	return parseMessage(Buffer.from(upload.mimeBase64, 'base64'));
}
const names = (message: ParsedMessage) => message.attachments.map((att) => att.filename);

async function forwarded(entity: string, seed?: MailboxSeed): Promise<ParsedMessage> {
	const t = liveMailTest();
	await deliver(t, entity, { seed });
	await runNextHook(t);
	expect(posts).toHaveLength(1);
	return sent();
}

describe('the files of a forwarded message', () => {
	it.each(['personal', 'shared'] as const)('go along from a %s mailbox', async (scope) => {
		const message = await forwarded(
			multipart('mixed', multipart('alternative', text('Hi there'), html('<p>Hi</p>')), pdf),
			{ scope }
		);
		expect(message.attachments).toHaveLength(1);
		expect(message.attachments[0]).toMatchObject({
			filename: 'contract.pdf',
			contentType: 'application/pdf',
			disposition: 'attachment',
			content: PDF,
		});
		expect(message.text).toBe('Hi there');
		expect(message.html).toBe('<p>Hi</p>');
	});

	it('leave with the sender, reply address and loop marks a forward always had', async () => {
		const message = await forwarded(multipart('mixed', text('Hi'), pdf));
		expect(message.from).toMatchObject({ value: [{ address: 'a@owlat.test' }] });
		expect(message.replyTo).toMatchObject({ value: [{ address: 'ines@example.com' }] });
		expect(message.to).toMatchObject({ value: [{ address: TARGET }] });
		expect(message.subject).toBe('Fwd: Papers');
		expect(message.headers.get('auto-submitted')).toBe('auto-forwarded');
		expect(message.headers.get('x-owlat-forwarded')).toBe('a@owlat.test');
		expect(message.headers.get('x-owlat-forwarded-from')).toBe('ines@example.com');
		expect(posts[0]).toMatchObject({
			from: 'a@owlat.test',
			replyTo: 'ines@example.com',
			allowedFromAddresses: ['a@owlat.test'],
			headers: { 'Auto-Submitted': 'auto-forwarded', 'X-Owlat-Forwarded': 'a@owlat.test' },
		});
	});

	it('show pictures in their place and keep the ones the text does not show', async () => {
		const picture = (cid: string, name: string) =>
			part(
				['Content-Type: image/png', 'Content-Disposition: inline' + name, `Content-ID: <${cid}>`],
				PNG
			);
		const message = await forwarded(
			multipart(
				'related',
				html('<p>Look</p><img src="cid:Logo%40Example.com">'),
				picture('logo@example.com', ''),
				picture('other@example.com', '; filename="other.png"')
			)
		);
		expect(message.attachments).toMatchObject([
			{ disposition: 'inline', contentId: 'logo@example.com', content: PNG },
			{ disposition: 'attachment', filename: 'other.png', content: PNG },
		]);
		expect(message.html).toContain('cid:Logo%40Example.com');
	});

	it('keep names and texts in any script and charset', async () => {
		const latin1 = Buffer.from('Grüße', 'latin1');
		const message = await forwarded(
			multipart(
				'mixed',
				text('Приве́т'),
				file(
					"filename*=UTF-8''%D1%80%D0%B0%D1%85%D1%83%D0%BD%D0%BE%D0%BA.pdf",
					'application/pdf',
					PDF
				),
				file(
					'filename="=?UTF-8?B?6KuL5rGC5pu4LnR4dA==?="',
					'text/plain; charset=iso-8859-1',
					latin1
				)
			)
		);
		expect(message.text).toBe('Приве́т');
		expect(names(message)).toEqual(['рахунок.pdf', '請求書.txt']);
		expect(message.attachments[1]!.content).toEqual(latin1);
		const raw = Buffer.from(uploads[0]!.mimeBase64, 'base64').toString('latin1');
		expect(raw).toContain('Content-Type: text/plain; charset=iso-8859-1');
	});

	it('include invitations, signatures, attached messages and winmail.dat', async () => {
		const attached = 'From: x@example.com\r\nSubject: Inner\r\n\r\nInner text';
		const invite = Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
		const message = await forwarded(
			multipart(
				'mixed',
				multipart(
					'alternative',
					text('Hi'),
					html('<p>Hi</p>'),
					part(['Content-Type: text/calendar; charset=utf-8; method=REQUEST'], invite)
				),
				part(['Content-Type: message/rfc822'], attached),
				part(['Content-Type: application/pkcs7-signature; name=smime.p7s'], Buffer.from('sig')),
				part(['Content-Type: application/ms-tnef; name=winmail.dat'], Buffer.from('tnef'))
			)
		);
		expect(names(message)).toEqual(['invite.ics', 'message.eml', 'smime.p7s', 'winmail.dat']);
		expect(message.attachments[0]!.content).toEqual(invite);
		expect(message.attachments[1]!.content.toString()).toBe(attached);
		const raw = Buffer.from(uploads[0]!.mimeBase64, 'base64').toString('latin1');
		expect(raw).toContain('Content-Type: text/calendar; charset=utf-8; method=REQUEST');
		// A message/* part may not be base64 (RFC 2046 §5.2.1), so it goes as a file.
		expect(raw).not.toContain('Content-Type: message/rfc822');
		// The gate for uploads would refuse most of these.
		expect(new Set(scanned.map((scan) => scan.policy))).toEqual(new Set(['received']));
	});

	it('leave out another version of the body', async () => {
		const t = liveMailTest();
		await deliver(
			t,
			multipart(
				'alternative',
				text('Hi'),
				part(['Content-Type: text/enriched'], '<bold>Hi</bold>'),
				html('<p>Hi</p>')
			)
		);
		await runNextHook(t);
		expect(posts).toMatchObject([{ html: '<p>Hi</p>', text: 'Hi' }]);
		expect(uploads).toEqual([]);
	});

	it('are opened from the encryption at rest', async () => {
		vi.stubEnv('INSTANCE_SECRET', 'a-secret-of-at-least-thirty-two-characters');
		const t = liveMailTest();
		const id = await deliver(t, multipart('mixed', text('Hi'), pdf));
		const isSealed = await t.run(async (ctx) => {
			const blob = await ctx.storage.get((await ctx.db.get(id))!.rawStorageId);
			return isSealedBytesAtRest(new Uint8Array(await blob!.arrayBuffer()));
		});
		expect(isSealed).toBe(true);
		await runNextHook(t);
		expect(sent().attachments[0]!.content).toEqual(PDF);
	});

	it('are read and scanned once for all targets', async () => {
		const t = liveMailTest();
		await deliver(t, multipart('mixed', text('Hi'), pdf), {
			targets: ['one@example.com', 'two@example.com'],
		});
		await runNextHook(t);
		expect(scanned).toHaveLength(1);
		expect(posts.map((post) => post.to)).toEqual(['one@example.com', 'two@example.com']);
		for (const post of posts) {
			expect(sent(post).to).toMatchObject({ value: [{ address: post.to }] });
			expect(names(sent(post))).toEqual(['contract.pdf']);
		}
	});
});

describe('the text of a forwarded message', () => {
	it('is complete when it is too large to be stored inline', async () => {
		const long = 'Grüße aus Köln. '.repeat(6_000);
		const t = liveMailTest();
		const id = await deliver(
			t,
			multipart('alternative', text(`${long}end`), html(`<p>${long}end</p>`))
		);
		const row = await t.run((ctx) => ctx.db.get(id));
		expect(row?.textBodyInline).toBeUndefined();
		expect(row?.htmlBodyInline).toBeUndefined();
		await runNextHook(t);
		expect(posts[0]!.text).toBe(`${long}end`);
		expect(posts[0]!.html).toBe(`<p>${long}end</p>`);
	});

	it.each([
		['message.html', html(`<p>${'Grüße. '.repeat(80_000)}end</p>`)],
		['message.txt', text(`${'Grüße. '.repeat(80_000)}end`)],
	])('goes as %s when the MTA would refuse it as too large', async (name, entity) => {
		const picture = part(['Content-Type: image/png', 'Content-ID: <logo@example.com>'], PNG);
		const message = await forwarded(multipart('related', entity, picture));
		expect(names(message)).toEqual([name, 'image.png']);
		expect(message.attachments[0]!.content.toString()).toContain('Grüße. end');
		expect(message.text).toBe(
			`Owlat forwarded this message from a@owlat.test.\n\n- The text is too long to show here. It is in the attached file ${name}.`
		);
		const limit = DEFAULT_CONTENT_MAX_SIZE_KB * 1024;
		expect(Buffer.byteLength(posts[0]!.html)).toBeLessThan(limit);
	});

	it('is mentioned when the parts of the message cannot be told apart', async () => {
		const t = liveMailTest();
		const mixed = multipart('mixed', text('Hi'), pdf);
		await deliver(t, mixed.replace(/boundary="b\d+"/, 'boundary="elsewhere"'));
		await runNextHook(t);
		expect(posts[0]!.text).toContain('Some parts of the message could not be read.');
	});

	it('is named as missing when its stored copy is gone', async () => {
		const t = liveMailTest();
		const id = await deliver(t, text('x'.repeat(70_000)));
		await t.run(async (ctx) => ctx.storage.delete((await ctx.db.get(id))!.textBodyStorageId!));
		await runNextHook(t);
		expect(posts[0]!.text).toContain('The text of the message could not be read.');
	});
});

describe('a file that cannot go along', () => {
	const two = multipart(
		'mixed',
		html('<p>Hi</p>'),
		pdf,
		file('filename="a&b.zip"', 'application/zip', Buffer.from('PK'))
	);
	const refusal = (answer: object) => (filename: string) =>
		filename === 'a&b.zip' ? answer : { clean: true };

	it.each([
		[{ clean: false, virus: 'Eicar', stage: 'clamav' }, 'malware was found in it'],
		[{ clean: false, stage: 'file_type_validation' }, 'programs and scripts are not forwarded'],
	])('is left out and named: %o', async (answer, reason) => {
		const t = liveMailTest();
		await deliver(t, two);
		scanAnswer = refusal(answer);
		await runNextHook(t);
		const message = sent();
		expect(names(message)).toEqual(['contract.pdf']);
		expect(message.text).toContain(`a&b.zip: ${reason}`);
		expect(message.html).toContain(`a&amp;b.zip: ${reason}`);
		expect(message.html).toContain('<p>Hi</p>');
		expect(message.text).toContain('a@owlat.test');
	});

	it('is named in the language of the mailbox owner', async () => {
		const t = liveMailTest();
		await deliver(t, two);
		await t.run((ctx) =>
			ctx.db.insert('userProfiles', {
				authUserId: 'user-A',
				email: 'a@example.com',
				locale: 'de',
				createdAt: NOW,
				updatedAt: NOW,
			})
		);
		scanAnswer = refusal({ clean: false, virus: 'Eicar', stage: 'clamav' });
		await runNextHook(t);
		expect(sent().text).toContain('a&b.zip: darin wurde Schadsoftware gefunden');
	});

	it('waits while the scanner is down, and goes when it answers', async () => {
		const t = liveMailTest();
		await deliver(t, two);
		scanAnswer = refusal({ clean: true, skipped: true });
		await runNextHook(t);
		expect(posts).toEqual([]);
		scanAnswer = () => ({ clean: true });
		await runNextHook(t);
		expect(names(sent())).toEqual(['contract.pdf', 'a&b.zip']);
		expect(await runNextHook(t)).toBeNull();
	});

	it('is left out and named when the scanner stays down', async () => {
		const t = liveMailTest();
		await deliver(t, two);
		scanAnswer = refusal({ clean: true, skipped: true });
		while (await runNextHook(t));
		expect(Date.now() - NOW).toBeLessThan(40 * 60 * 1000);
		expect(posts).toHaveLength(1);
		expect(names(sent())).toEqual(['contract.pdf']);
		expect(sent().text).toContain('a&b.zip: it could not be checked for malware');
	});

	it('goes unscanned at once where no scanner runs, like any other send', async () => {
		const t = liveMailTest();
		await deliver(t, two);
		scanAnswer = () => ({ clean: true, skipped: true, hasScanner: false });
		await runNextHook(t);
		expect(names(sent())).toEqual(['contract.pdf', 'a&b.zip']);
		expect(sent().text).toBe('Hi');
	});

	it('goes unscanned where file scanning is switched off, like any other send', async () => {
		const t = liveMailTest();
		await deliver(t, two);
		await t.run(async (ctx) => {
			const settings = await ctx.db.query('instanceSettings').first();
			await ctx.db.patch(settings!._id, {
				featureFlags: { ...settings!.featureFlags, 'scan.files': false },
			});
		});
		scanAnswer = () => ({ clean: true, skipped: true });
		await runNextHook(t);
		expect(names(sent())).toEqual(['contract.pdf', 'a&b.zip']);
	});

	it('is left out and named when the message would get too large', async () => {
		const t = liveMailTest();
		await deliver(
			t,
			multipart(
				'mixed',
				text('Hi'),
				file('filename="film.bin"', 'application/octet-stream', Buffer.alloc(19 * 1024 * 1024)),
				pdf
			)
		);
		await runNextHook(t);
		expect(names(sent())).toEqual(['contract.pdf']);
		expect(sent().text).toContain('film.bin: the message would have become too large');
	});

	it('is named when the stored message is gone', async () => {
		const t = liveMailTest();
		const id = await deliver(t, multipart('mixed', text('Hi'), pdf));
		await t.run(async (ctx) => ctx.storage.delete((await ctx.db.get(id))!.rawStorageId));
		await runNextHook(t);
		expect(posts[0]!.text).toContain('contract.pdf: it could not be read');
		expect(posts[0]!.text).toContain('Hi');
	});

	it('is mentioned when it may be inside the encrypted part', async () => {
		const t = liveMailTest();
		const id = await deliver(
			t,
			multipart(
				'encrypted',
				part(['Content-Type: application/pgp-encrypted'], 'Version: 1'),
				part(['Content-Type: application/octet-stream; name=encrypted.asc'], 'ciphertext')
			)
		);
		await t.run((ctx) =>
			ctx.db.patch(id, {
				inboundEncryptionInfo: {
					isSealed: true,
					isDecrypted: true,
					cipherSuite: 'pgp-mime',
					isSignatureValid: false,
				},
			})
		);
		await runNextHook(t);
		expect(names(sent())).toContain('encrypted.asc');
		expect(sent().text).toContain('The original was encrypted.');
	});
});

describe('a forward with files the MTA did not take', () => {
	it.each([
		['the upload', 503],
		['the upload, which an older MTA does not know,', 404],
	])('sends the same message again after %s was refused with %s', async (_what, status) => {
		const t = liveMailTest();
		await deliver(t, multipart('mixed', text('Hi'), pdf));
		uploadStatus = status;
		await runNextHook(t);
		expect(posts).toEqual([]);
		uploadStatus = 200;
		await runNextHook(t);
		expect(posts).toHaveLength(1);
		expect(uploads[1]).toEqual(uploads[0]);
		expect(await runNextHook(t)).toBeNull();
	});

	it('sends the same message under the same id after the post was refused', async () => {
		const t = liveMailTest();
		await deliver(t, multipart('mixed', text('Hi'), pdf));
		postStatus = 503;
		await runNextHook(t);
		postStatus = 200;
		await runNextHook(t);
		expect(posts).toHaveLength(2);
		expect(posts[1]!.messageId).toBe(posts[0]!.messageId);
		expect(uploads[1]).toEqual(uploads[0]);
	});
});
