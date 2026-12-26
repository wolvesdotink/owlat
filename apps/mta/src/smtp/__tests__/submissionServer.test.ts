import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { SmtpListener, SmtpReply } from '@owlat/smtp-listener';
import { Client } from '@owlat/smtp-listener/testClient';
import Redis from 'ioredis-mock';
import type RealRedis from 'ioredis';

vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const { lookupCredentialMock, verifyAppPasswordMock, claimAllowanceMock } = vi.hoisted(() => ({
	claimAllowanceMock: vi.fn(),
	lookupCredentialMock: vi.fn(),
	verifyAppPasswordMock: vi.fn(),
}));
vi.mock('../../auth/credentials.js', () => ({ lookupCredential: lookupCredentialMock }));
vi.mock('../../auth/postboxAuth.js', () => ({ verifyPostboxAppPassword: verifyAppPasswordMock }));
vi.mock('../mailboxAllowance.js', () => ({ claimMailboxAllowance: claimAllowanceMock }));

import {
	buildOnMailFrom,
	createSubmissionServer,
	createImplicitTlsSubmissionServer,
	SUBMISSION_COMMAND_TIMEOUT_MS,
} from '../submissionServer.js';
import { buildAuthenticate } from '../submissionAuth.js';
import { buildOnData } from '../submissionData.js';
import type { SubmissionSessionState, AuthenticatedSession } from '../submissionSession.js';
import type { MtaConfig } from '../../config.js';
import type { EmailJob } from '../../types.js';
import type { Queue } from 'groupmq';
import { promoteIntakeReceipt } from '../../routes/sendReceipt.js';
import { watchSlotScripts } from '../../__tests__/helpers/connectionSlotScripts.js';
import { socketClosed } from '../../__tests__/helpers/socketClosed.js';
import { prepareSignedMessage } from '../send/compose.js';
import { CONTENT_STORE_MAX_BYTES, releaseJobContent } from '../../queue/contentStore.js';
import { parseMessage } from '@owlat/mail-message';
import { generateKeyPairSync } from 'node:crypto';
import { dkimSignaturePhase } from '../../dispatch/phases/dkimSignature.js';
import { clearCache as clearDkimCache, setDkimKey } from '../dkimStore.js';
import { DkimSignatureUnavailableError } from '../dkim.js';
import {
	SUBMISSION_DEDUPLICATION_MAIL_PARAMETER,
	SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER,
} from '../submissionIdentity.js';

const config = {
	apiKey: 'master-secret-key',
	submissionMaxAuthFailuresPerIp: 5,
} as MtaConfig;
const redis = {} as never;
const checkFile = vi.fn(async (): Promise<string | null> => null);

// A minimal listener session for driving the exported hooks directly. The hooks
// read only `remoteAddress`, `clientHostname`, `authenticated` and mutate/read
// the typed `state` (which replaces the old `sessionAuth` WeakMap).
interface TestSession {
	remoteAddress: string;
	clientHostname?: string;
	authenticated?: boolean;
	state: SubmissionSessionState;
	mailFrom?: { address: string; params?: Record<string, string> };
	rcptTo: Array<{ address: string }>;
}

function makeSession(overrides: Partial<TestSession> = {}): TestSession {
	return { remoteAddress: '', state: {}, rcptTo: [], ...overrides };
}

async function authCall(
	auth: { username?: string; password?: string },
	sessionOverrides: Partial<TestSession> = {},
	r: RealRedis | typeof redis = redis,
	cfg: MtaConfig = config
) {
	const session = makeSession(sessionOverrides);
	const outcome = await buildAuthenticate({ redis: r as never, config: cfg })(
		{ username: auth.username ?? '', password: auth.password ?? '' },
		session as never
	);
	return { outcome, session };
}

function headerAddresses(raw: string, header: string): string[] {
	const value = raw.match(new RegExp(`^${header}: (.+)$`, 'im'))?.[1] ?? '';
	return [...value.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+/gi)].map(([address]) => address!);
}

/** GroupMQ rejects for a job it does not hold; it never answers null. */
function heldJob(queued: ReadonlyMap<string, unknown>) {
	return vi.fn(async (jobId: string) => {
		if (!queued.has(jobId)) throw new Error(`Job ${jobId} not found`);
		return queued.get(jobId);
	});
}

async function dataCall(
	raw: string,
	auth: AuthenticatedSession | undefined,
	envelope: { from?: string; recipients?: string[] } = {}
) {
	const queued = new Map<string, unknown>();
	const queue = {
		add: vi.fn(
			async (options: { groupId: string; data: EmailJob; jobId?: string; orderMs?: number }) => {
				if (options.jobId) queued.set(options.jobId, options);
			}
		),
		getJob: heldJob(queued),
		getWaitingCount: vi.fn(async () => 0),
	};
	const receiptRedis = new Redis();
	const recipients = envelope.recipients ?? [
		...headerAddresses(raw, 'To'),
		...headerAddresses(raw, 'Cc'),
	];
	const session = makeSession({
		authenticated: auth !== undefined,
		state: { auth },
		mailFrom: { address: envelope.from ?? headerAddresses(raw, 'From')[0] ?? '' },
		rcptTo: recipients.map((address) => ({ address })),
	});
	const reply = await buildOnData({
		queue: queue as never,
		redis: receiptRedis as never,
		config,
		checkFile,
	})(Buffer.from(raw), session as never);
	return { reply: reply as SmtpReply | undefined, queue, receiptRedis };
}

function acceptingDataHarness() {
	const receiptRedis = new Redis();
	const queued = new Map<string, unknown>();
	const queue = {
		add: vi.fn(
			async (options: { groupId: string; data: EmailJob; jobId?: string; orderMs?: number }) => {
				queued.set(options.jobId!, options);
			}
		),
		getJob: heldJob(queued),
		getWaitingCount: vi.fn(async () => 0),
	};
	return {
		queue,
		queued,
		receiptRedis,
		onData: buildOnData({ queue: queue as never, redis: receiptRedis as never, config, checkFile }),
	};
}

beforeEach(() => {
	lookupCredentialMock.mockReset().mockResolvedValue(null);
	verifyAppPasswordMock.mockReset().mockResolvedValue(null);
	claimAllowanceMock.mockReset().mockResolvedValue(null);
	checkFile.mockReset().mockResolvedValue(null);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('submission authenticate — auth chain', () => {
	it('accepts the master key and binds a master session', async () => {
		const { outcome, session } = await authCall({ username: 'x', password: 'master-secret-key' });
		expect(outcome).toEqual({ ok: true, user: 'master' });
		expect(session.state.auth).toMatchObject({ organizationId: '__master__' });
	});

	it('rejects a wrong key when no credential matches', async () => {
		const { outcome, session } = await authCall({ username: 'x', password: 'wrong' });
		expect(outcome.ok).toBe(false);
		expect(session.state.auth).toBeUndefined();
	});

	it('rejects an empty password without hitting any backend', async () => {
		const { outcome } = await authCall({ username: 'x', password: '' });
		expect(outcome.ok).toBe(false);
		expect(lookupCredentialMock).not.toHaveBeenCalled();
		expect(verifyAppPasswordMock).not.toHaveBeenCalled();
	});

	it('accepts a per-org credential', async () => {
		lookupCredentialMock.mockResolvedValue({ organizationId: 'org1', name: 'ci-cred' });
		const { outcome, session } = await authCall({ username: 'x', password: 'org-key' });
		expect(outcome).toEqual({ ok: true, user: 'ci-cred' });
		expect(session.state.auth).toMatchObject({ organizationId: 'org1', credentialName: 'ci-cred' });
	});

	it('binds the credential verified-domain set onto the session identity', async () => {
		lookupCredentialMock.mockResolvedValue({
			organizationId: 'org1',
			name: 'ci-cred',
			allowedDomains: ['brand.com', 'brand.net'],
		});
		const { session } = await authCall({ username: 'x', password: 'org-key' });
		expect(session.state.auth?.allowedDomains).toEqual(['brand.com', 'brand.net']);
	});

	it('accepts a Postbox app password and binds the mailbox identity', async () => {
		verifyAppPasswordMock.mockResolvedValue({
			organizationId: 'org1',
			mailboxId: 'mb1',
			appPasswordId: 'ap1',
			userId: 'u1',
		});
		const { outcome, session } = await authCall({
			username: 'Jane@Example.com',
			password: 'app-pass',
		});
		expect(outcome).toEqual({ ok: true, user: 'Jane@Example.com' });
		expect(session.state.auth).toMatchObject({
			postbox: { mailboxAddress: 'jane@example.com', mailboxId: 'mb1' },
		});
	});

	it('skips the app-password round-trip when the username is not an email', async () => {
		const { outcome } = await authCall({ username: 'not-an-email', password: 'whatever' });
		expect(outcome.ok).toBe(false);
		expect(verifyAppPasswordMock).not.toHaveBeenCalled();
	});

	it('forwards the announced EHLO client name so the server can record lastUsedUa', async () => {
		verifyAppPasswordMock.mockResolvedValue({
			organizationId: 'org1',
			mailboxId: 'mb1',
			appPasswordId: 'ap1',
			userId: 'u1',
		});
		await authCall(
			{ username: 'jane@example.com', password: 'app-pass' },
			{ clientHostname: 'thunderbird.local' }
		);
		expect(verifyAppPasswordMock).toHaveBeenCalledWith(
			config,
			'jane@example.com',
			'app-pass',
			'smtp',
			expect.objectContaining({ clientName: 'thunderbird.local' })
		);
	});

	it('forwards undefined when no EHLO client name is available', async () => {
		verifyAppPasswordMock.mockResolvedValue({
			organizationId: 'org1',
			mailboxId: 'mb1',
			appPasswordId: 'ap1',
			userId: 'u1',
		});
		await authCall({ username: 'jane@example.com', password: 'app-pass' }, {});
		expect(verifyAppPasswordMock).toHaveBeenCalledWith(
			config,
			'jane@example.com',
			'app-pass',
			'smtp',
			expect.objectContaining({ clientName: undefined })
		);
	});

	it('forwards the peer address so the server throttles per submission client', async () => {
		await authCall(
			{ username: 'jane@example.com', password: 'app-pass' },
			{ remoteAddress: '::ffff:203.0.113.7' }
		);
		expect(verifyAppPasswordMock).toHaveBeenCalledWith(
			config,
			'jane@example.com',
			'app-pass',
			'smtp',
			expect.objectContaining({ remoteIp: '::ffff:203.0.113.7' })
		);
	});

	it('fails closed when the credential backend throws', async () => {
		lookupCredentialMock.mockRejectedValue(new Error('redis down'));
		const { outcome } = await authCall({ username: 'x', password: 'org-key' });
		expect(outcome.ok).toBe(false);
	});
});

describe('submission onData — recipients, forgery guard, fan-out', () => {
	const baseMime = (from: string, to: string) =>
		`From: ${from}\r\nTo: ${to}\r\nSubject: hello\r\n\r\nbody text\r\n`;

	it('rejects an unauthenticated session', async () => {
		const { reply, queue } = await dataCall(baseMime('a@b.com', 'c@d.com'), undefined);
		expect(reply?.code).toBe(530);
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('rejects a message with no recipients', async () => {
		const { reply } = await dataCall('From: a@b.com\r\nSubject: x\r\n\r\nhi\r\n', {
			organizationId: 'org1',
			credentialName: 'cred',
		});
		expect(reply?.code).toBe(554);
	});

	it('rejects a Postbox session forging a different From identity (553 5.7.1)', async () => {
		const { reply, queue } = await dataCall(baseMime('ceo@example.com', 'victim@x.com'), {
			organizationId: 'org1',
			credentialName: 'postbox:jane@example.com',
			postbox: {
				mailboxId: 'mb1',
				mailboxAddress: 'jane@example.com',
				appPasswordId: 'ap1',
				userId: 'u1',
			},
		});
		expect(reply?.code).toBe(553);
		expect(reply?.enhanced).toBe('5.7.1');
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('accepts a Postbox session sending as its own mailbox (case-insensitive)', async () => {
		const { reply, queue } = await dataCall(baseMime('Jane@Example.com', 'friend@x.com'), {
			organizationId: 'org1',
			credentialName: 'postbox:jane@example.com',
			postbox: {
				mailboxId: 'mb1',
				mailboxAddress: 'jane@example.com',
				appPasswordId: 'ap1',
				userId: 'u1',
			},
		});
		expect(reply).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(1);
		const job = queue.add.mock.calls[0]![0].data;
		expect(job.messageId).toMatch(/^pb-smtp-mb1-/);
		expect(job.from).toBe('jane@example.com');
		// Postbox mail sent from a desktop client rides the same lane as the
		// webmail dispatch path (plan 2.13).
		expect(job.queueLane).toBe('postbox');
		expect(queue.add.mock.calls[0]![0].groupId).toBe('postbox:transactional:x.com');
	});

	it('queues nothing for a Postbox session over the sending limit of its mailbox', async () => {
		const overLimit = { code: 451, enhanced: '4.7.1', text: 'Try again in 40 minutes' };
		claimAllowanceMock.mockResolvedValue(overLimit);
		const { reply, queue } = await dataCall(
			baseMime('jane@example.com', 'friend@x.com'),
			{
				organizationId: 'org1',
				credentialName: 'postbox:jane@example.com',
				postbox: {
					mailboxId: 'mb1',
					mailboxAddress: 'jane@example.com',
					appPasswordId: 'ap1',
					userId: 'u1',
				},
			},
			{ recipients: ['friend@x.com', 'friend@X.com', 'other@x.com'] }
		);
		expect(reply).toEqual(overLimit);
		expect(queue.add).not.toHaveBeenCalled();
		expect(claimAllowanceMock).toHaveBeenCalledWith(expect.anything(), 'mb1', expect.any(String), [
			'friend@x.com',
			'other@x.com',
		]);
	});

	it('allows master/credential sessions to send any From and fans out per recipient', async () => {
		const mime =
			'From: anyone@brand.com\r\nTo: a@x.com, b@y.com\r\nCc: c@z.com\r\nSubject: s\r\n\r\nhi\r\n';
		const { reply, queue, receiptRedis } = await dataCall(mime, {
			organizationId: 'org1',
			credentialName: 'cred',
		});
		expect(reply).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(3);
		const jobs = queue.add.mock.calls.map((c) => c[0].data);
		expect(jobs.map((j) => j.to).sort()).toEqual(['a@x.com', 'b@y.com', 'c@z.com']);
		// Only mailboxes have a limit of their own; a credential has its organization's.
		expect(claimAllowanceMock).not.toHaveBeenCalled();
		for (const [index, j] of jobs.entries()) {
			expect(j.organizationId).toBe('org1');
			expect(j.dkimDomain).toBe('brand.com');
			expect(j.messageId).toMatch(/^smtp-/);
			expect(queue.add.mock.calls[index]![0].jobId).toBe(j.intakeReceiptId);
			await promoteIntakeReceipt(receiptRedis as never, j);
			expect(await receiptRedis.get(`mta:work-attempts:${j.intakeReceiptId}`)).toContain(
				'"state":"accepted"'
			);
		}
	});

	it('rejects a per-org credential sending From a domain outside its verified set (553 5.7.1)', async () => {
		const { reply, queue } = await dataCall(baseMime('spoof@victim-tenant.com', 'target@x.com'), {
			organizationId: 'org1',
			credentialName: 'cred',
			allowedDomains: ['brand.com', 'brand.net'],
		});
		expect(reply?.code).toBe(553);
		expect(reply?.enhanced).toBe('5.7.1');
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('accepts a per-org credential sending From a verified domain (case-insensitive)', async () => {
		const { reply, queue } = await dataCall(baseMime('Sales@Brand.com', 'target@x.com'), {
			organizationId: 'org1',
			credentialName: 'cred',
			allowedDomains: ['brand.com'],
		});
		expect(reply).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(1);
		expect(queue.add.mock.calls[0]![0].data.dkimDomain).toBe('brand.com');
		// A per-org credential stays on the shared transactional group.
		expect(queue.add.mock.calls[0]![0].data.queueLane).toBeUndefined();
		expect(queue.add.mock.calls[0]![0].groupId).toBe('transactional:x.com');
	});

	it('rejects any From for a per-org credential with an empty verified set (fail-closed)', async () => {
		const { reply, queue } = await dataCall(baseMime('anyone@brand.com', 'target@x.com'), {
			organizationId: 'org1',
			credentialName: 'cred',
			allowedDomains: [],
		});
		expect(reply?.code).toBe(553);
		expect(reply?.enhanced).toBe('5.7.1');
		expect(queue.add).not.toHaveBeenCalled();
	});

	it('does not domain-restrict the master session (broad send, no allowedDomains)', async () => {
		const { reply, queue } = await dataCall(baseMime('anyone@any-domain.com', 'target@x.com'), {
			organizationId: '__master__',
			credentialName: 'master',
		});
		expect(reply).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(1);
	});

	it('uses the SMTP envelope recipient order and removes exact duplicates', async () => {
		const mime = baseMime('sender@brand.com', 'header-only@ignored.example');
		const { reply, queue } = await dataCall(
			mime,
			{ organizationId: 'org1', credentialName: 'cred' },
			{
				from: 'bounce@brand.com',
				recipients: ['first@Example.COM', 'first@example.com', 'second@else.net'],
			}
		);

		expect(reply).toBeUndefined();
		expect(queue.add.mock.calls.map(([options]) => options.data.to)).toEqual([
			'first@example.com',
			'second@else.net',
		]);
	});

	describe('while the queue is full', () => {
		const postbox = {
			organizationId: 'org1',
			credentialName: 'postbox:jane@example.com',
			postbox: {
				mailboxId: 'mb1',
				mailboxAddress: 'jane@example.com',
				appPasswordId: 'ap1',
				userId: 'u1',
			},
		};
		const credential = { organizationId: 'org1', credentialName: 'cred' };

		/** Submit one message to `recipients` with `depth` messages waiting. */
		async function submit(
			harness: ReturnType<typeof acceptingDataHarness>,
			auth: AuthenticatedSession,
			depth: number,
			recipients = ['friend@x.com']
		) {
			// The intake reads the depth once a second.
			vi.advanceTimersByTime(1_000);
			harness.queue.getWaitingCount.mockResolvedValue(depth);
			const session = makeSession({
				authenticated: true,
				state: { auth },
				mailFrom: { address: 'jane@example.com' },
				rcptTo: recipients.map((address) => ({ address })),
			});
			const raw = Buffer.from(baseMime('jane@example.com', 'friend@x.com'));
			return (await harness.onData(raw, session as never)) as SmtpReply | undefined;
		}

		beforeEach(async () => {
			await new Redis().flushall();
			vi.useFakeTimers({ toFake: ['Date', 'performance'] });
		});

		it.each([
			{ who: 'a credential', auth: credential, depth: 9_000, code: undefined },
			{ who: 'a credential', auth: credential, depth: 9_001, code: 452 },
			{ who: 'a mailbox', auth: postbox, depth: 10_000, code: undefined },
			{ who: 'a mailbox', auth: postbox, depth: 10_001, code: 452 },
		])('answers $code to $who with $depth messages waiting', async ({ auth, depth, code }) => {
			const harness = acceptingDataHarness();
			expect((await submit(harness, auth, depth))?.code).toBe(code);
			expect(harness.queue.add).toHaveBeenCalledTimes(code ? 0 : 1);
		});

		it('accepts the repeat of a message it already took', async () => {
			const harness = acceptingDataHarness();
			expect(await submit(harness, postbox, 0)).toBeUndefined();
			expect(await submit(harness, postbox, 10_001)).toBeUndefined();
			expect((await submit(harness, postbox, 10_001, ['new@x.com']))?.code).toBe(452);
			expect(harness.queue.add).toHaveBeenCalledTimes(1);
		});
	});

	it('reconciles partial fan-out and retries only the missing recipient', async () => {
		const receiptRedis = new Redis();
		await receiptRedis.flushall();
		const queued = new Map<string, unknown>();
		let failSecond = true;
		const queue = {
			add: vi.fn(
				async (options: { groupId: string; data: EmailJob; jobId?: string; orderMs?: number }) => {
					if (options.data.to === 'second@example.net' && failSecond) {
						failSecond = false;
						throw new Error('queue unavailable');
					}
					queued.set(options.jobId!, options);
				}
			),
			getJob: heldJob(queued),
			getWaitingCount: vi.fn(async () => 0),
		};
		const auth = { organizationId: 'org1', credentialName: 'cred' };
		const session = makeSession({
			authenticated: true,
			state: { auth },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'partial-fanout-1' },
			},
			rcptTo: [{ address: 'first@example.com' }, { address: 'second@example.net' }],
		});
		const message = Buffer.from(baseMime('sender@brand.com', 'ignored@example.org'));
		const onData = buildOnData({
			queue: queue as never,
			redis: receiptRedis as never,
			config,
			checkFile,
		});

		expect((await onData(message, session as never))?.code).toBe(451);
		session.rcptTo = [{ address: 'second@example.net' }, { address: 'first@example.com' }];
		expect(await onData(message, session as never)).toBeUndefined();

		const firstAdds = queue.add.mock.calls.filter(
			([options]) => options.data.to === 'first@example.com'
		);
		const secondAdds = queue.add.mock.calls.filter(
			([options]) => options.data.to === 'second@example.net'
		);
		expect(firstAdds).toHaveLength(1);
		expect(secondAdds).toHaveLength(2);
		expect(secondAdds[0]![0].jobId).toBe(secondAdds[1]![0].jobId);
	});

	it('reconciles a committed recipient when a partial fan-out retry contains only that recipient', async () => {
		const receiptRedis = new Redis();
		await receiptRedis.flushall();
		const queued = new Map<string, unknown>();
		const queue = {
			add: vi.fn(
				async (options: { groupId: string; data: EmailJob; jobId?: string; orderMs?: number }) => {
					if (options.data.to === 'second@example.net') throw new Error('queue unavailable');
					queued.set(options.jobId!, options);
				}
			),
			getJob: heldJob(queued),
			getWaitingCount: vi.fn(async () => 0),
		};
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: { address: 'sender@brand.com' },
			rcptTo: [{ address: 'first@example.com' }, { address: 'second@example.net' }],
		});
		const message = Buffer.from(baseMime('sender@brand.com', 'ignored@example.org'));
		const onData = buildOnData({
			queue: queue as never,
			redis: receiptRedis as never,
			config,
			checkFile,
		});

		expect((await onData(message, session as never))?.code).toBe(451);
		const committedJobId = queue.add.mock.calls[0]![0].jobId;
		session.rcptTo = [{ address: 'first@example.com' }];
		expect(await onData(message, session as never)).toBeUndefined();

		const firstAdds = queue.add.mock.calls.filter(
			([options]) => options.data.to === 'first@example.com'
		);
		expect(firstAdds).toHaveLength(1);
		expect(firstAdds[0]![0].jobId).toBe(committedJobId);
	});

	it('accepts a lost queue response after reconciling the committed job', async () => {
		const receiptRedis = new Redis();
		await receiptRedis.flushall();
		const queued = new Map<string, unknown>();
		const queue = {
			add: vi.fn(
				async (options: { groupId: string; data: EmailJob; jobId?: string; orderMs?: number }) => {
					queued.set(options.jobId!, options);
					throw new Error('response lost');
				}
			),
			getJob: heldJob(queued),
			getWaitingCount: vi.fn(async () => 0),
		};
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'lost-response-1' },
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});

		const reply = await buildOnData({
			queue: queue as never,
			redis: receiptRedis as never,
			config,
			checkFile,
		})(Buffer.from(baseMime('sender@brand.com', 'recipient@example.com')), session as never);

		expect(reply).toBeUndefined();
		expect(queue.add).toHaveBeenCalledOnce();
	});

	it('retries safely after the client-key binding commits but its response is lost', async () => {
		const { queue, receiptRedis, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'lost-binding-response-1' },
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const data = Buffer.from(baseMime('sender@brand.com', 'recipient@example.com'));
		const committedEval = receiptRedis.eval.bind(receiptRedis) as (
			...args: unknown[]
		) => Promise<unknown>;
		let loseResponse = true;
		const evalSpy = vi
			.spyOn(receiptRedis, 'eval')
			.mockImplementation(async (...args: unknown[]) => {
				const result = await committedEval(...args);
				if (loseResponse && String(args[0]).includes("local existing = redis.call('HGET'")) {
					loseResponse = false;
					throw new Error('binding response lost');
				}
				return result;
			});

		expect(await onData(data, session as never)).toMatchObject({ code: 451 });
		expect(queue.add).not.toHaveBeenCalled();
		evalSpy.mockRestore();
		expect(await onData(data, session as never)).toBeUndefined();
		expect(queue.add).toHaveBeenCalledOnce();
	});

	it('rejects recipient expansion for an existing client key before enqueue', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'recipient-binding-1' },
			},
			rcptTo: [{ address: 'first@example.com' }, { address: 'second@example.net' }],
		});
		const data = Buffer.from(baseMime('sender@brand.com', 'ignored@example.org'));

		expect(await onData(data, session as never)).toBeUndefined();
		session.rcptTo = [
			{ address: 'second@example.net' },
			{ address: 'first@example.com' },
			{ address: 'added@example.org' },
		];
		expect(await onData(data, session as never)).toMatchObject({
			code: 554,
			enhanced: '5.5.4',
		});
		expect(queue.add).toHaveBeenCalledTimes(2);
	});

	it('does not extend a client-key binding horizon on matching retries', async () => {
		// The mock Redis counts TTLs against Date.now(), so fake Date alone lets
		// the retry land later without real time passing.
		vi.useFakeTimers({ toFake: ['Date'] });
		const { queue, receiptRedis, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'fixed-horizon-1' },
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const data = Buffer.from(baseMime('sender@brand.com', 'recipient@example.com'));

		expect(await onData(data, session as never)).toBeUndefined();
		const [bindingKey] = await receiptRedis.keys('mta:submission-idempotency:*');
		expect(bindingKey).toBeDefined();
		const initialTtl = await receiptRedis.pttl(bindingKey!);
		vi.advanceTimersByTime(25);
		expect(await onData(data, session as never)).toBeUndefined();
		const retryTtl = await receiptRedis.pttl(bindingKey!);

		expect(retryTtl).toBeLessThan(initialTtl - 10);
		expect(queue.add).toHaveBeenCalledOnce();
	});

	it('deduplicates byte-identical retries but treats changed DATA as a new submission', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: { address: 'sender@brand.com' },
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const original = Buffer.from(baseMime('sender@brand.com', 'recipient@example.com'));

		expect(await onData(original, session as never)).toBeUndefined();
		expect(await onData(original, session as never)).toBeUndefined();
		expect(
			await onData(
				Buffer.from(
					baseMime('sender@brand.com', 'recipient@example.com').replace('hello', 'changed')
				),
				session as never
			)
		).toBeUndefined();

		expect(queue.add).toHaveBeenCalledTimes(2);
		expect(queue.add.mock.calls[0]![0].jobId).not.toBe(queue.add.mock.calls[1]![0].jobId);
	});

	it('reconciles an identical client-key retry and rejects changed DATA with 554', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: { address: 'sender@brand.com' },
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const original = baseMime('sender@brand.com', 'recipient@example.com').replace(
			'Subject: hello',
			'Subject: hello\r\nX-Owlat-Idempotency-Key: client-transaction-1'
		);

		expect(await onData(Buffer.from(original), session as never)).toBeUndefined();
		expect(await onData(Buffer.from(original), session as never)).toBeUndefined();
		expect(
			await onData(Buffer.from(original.replace('body text', 'retry')), session as never)
		).toMatchObject({ code: 554, enhanced: '5.5.4' });
		expect(queue.add).toHaveBeenCalledOnce();
	});

	it('rejects reuse of a client key with a different envelope sender', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'sender-binding-1' },
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const data = Buffer.from(baseMime('sender@brand.com', 'recipient@example.com'));

		expect(await onData(data, session as never)).toBeUndefined();
		session.mailFrom!.address = 'other@brand.com';
		expect(await onData(data, session as never)).toMatchObject({
			code: 554,
			enhanced: '5.5.4',
		});
		expect(queue.add).toHaveBeenCalledOnce();
	});

	it('allows intentional byte-identical sends when the client changes transaction identity', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'intentional-send-1' },
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const identicalData = Buffer.from(baseMime('sender@brand.com', 'recipient@example.com'));

		expect(await onData(identicalData, session as never)).toBeUndefined();
		session.mailFrom!.params![SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER] = 'intentional-send-2';
		expect(await onData(identicalData, session as never)).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(2);
		expect(queue.add.mock.calls[0]![0].jobId).not.toBe(queue.add.mock.calls[1]![0].jobId);
	});

	it('allows intentional byte-identical sends with transaction-scoped deduplication disabled', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: { [SUBMISSION_DEDUPLICATION_MAIL_PARAMETER]: 'OFF' },
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});
		const identicalData = Buffer.from(baseMime('sender@brand.com', 'recipient@example.com'));

		expect(await onData(identicalData, session as never)).toBeUndefined();
		expect(await onData(identicalData, session as never)).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(2);
		expect(queue.add.mock.calls[0]![0].jobId).not.toBe(queue.add.mock.calls[1]![0].jobId);
	});

	it('rejects conflicting transaction identity and deduplication controls before enqueue', async () => {
		const { queue, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth: { organizationId: 'org1', credentialName: 'cred' } },
			mailFrom: {
				address: 'sender@brand.com',
				params: {
					[SUBMISSION_IDEMPOTENCY_MAIL_PARAMETER]: 'conflict-1',
					[SUBMISSION_DEDUPLICATION_MAIL_PARAMETER]: 'OFF',
				},
			},
			rcptTo: [{ address: 'recipient@example.com' }],
		});

		expect(
			await onData(
				Buffer.from(baseMime('sender@brand.com', 'recipient@example.com')),
				session as never
			)
		).toMatchObject({ code: 554, enhanced: '5.5.4' });
		expect(queue.add).not.toHaveBeenCalled();
	});

	// Regression-lock the DKIM identifier-alignment invariant for the submission
	// path: the queued job's dkimDomain MUST equal the RFC5322.From domain (never
	// the recipient domain), because the worker signs with the dkimDomain key and
	// DMARC (RFC 7489 §3.1.1) only passes when the DKIM d= aligns with From.
	it('sets queued dkimDomain to the From domain (DKIM alignment, RFC 7489 §3.1.1)', async () => {
		const { reply, queue } = await dataCall(
			baseMime('Sales <sales@SenderBrand.com>', 'rcpt@recipientdomain.net'),
			{ organizationId: 'org1', credentialName: 'cred' }
		);
		expect(reply).toBeUndefined();
		const job = queue.add.mock.calls[0]![0].data;
		expect(job.dkimDomain).toBe('senderbrand.com');
		expect(job.dkimDomain).toBe((job.from as string).split('@')[1]);
		expect(job.dkimDomain).not.toBe('recipientdomain.net');
	});

	// A client may put UTF-8 straight in the Subject (RFC 6532). The queued job
	// carries it decoded, and the composer re-encodes it as RFC 2047 on the way
	// out, so the recipient reads the subject the client wrote.
	it('relays a raw UTF-8 subject to the recipient intact', async () => {
		const subject = 'Grüße aus Köln — voilà 😠';
		const { reply, queue } = await dataCall(
			`From: Jörg <joerg@brand.com>\r\nTo: rcpt@x.com\r\nSubject: ${subject}\r\n\r\nhi\r\n`,
			{ organizationId: 'org1', credentialName: 'cred' }
		);
		expect(reply).toBeUndefined();
		const job = queue.add.mock.calls[0]![0].data;
		expect(job.subject).toBe(subject);

		const { signedBytes } = await prepareSignedMessage(
			job,
			{
				returnPathDomain: 'bounces.example.com',
				mtaSecret: 'test-mta-secret-at-least-32-bytes-long!!',
			} as MtaConfig,
			new Redis() as never
		);
		const headerBlock = signedBytes.toString('latin1').split('\r\n\r\n')[0]!;
		expect(headerBlock).not.toMatch(/[\u0080-\uffff]/);
		expect(headerBlock).toMatch(/^Subject: =\?UTF-8\?/m);
		expect(parseMessage(signedBytes).subject).toBe(subject);
	});
});

describe('what the recipients of a submitted message get', () => {
	const auth = { organizationId: 'org1', credentialName: 'cred' };
	const composeConfig = {
		returnPathDomain: 'bounces.example.com',
		mtaSecret: 'test-mta-secret-at-least-32-bytes-long!!',
	} as MtaConfig;
	const message = [
		'From: "Ann Example" <ann@brand.com>',
		'To: b@x.com, "Cy" <c@y.com>',
		'Cc: d@z.com',
		'Bcc: hidden@example.net',
		'Reply-To: team@brand.com',
		'Message-ID: <own@brand.com>',
		'In-Reply-To: <parent@x.com>',
		'References: <root@x.com> <parent@x.com>',
		'Subject: files',
		'MIME-Version: 1.0',
		'Content-Type: multipart/mixed; boundary=b',
		'',
		'--b',
		'Content-Type: text/plain; charset=utf-8',
		'',
		'1 < 2 & done',
		'--b',
		'Content-Type: application/pdf',
		'Content-Disposition: attachment; filename="offer.pdf"',
		'Content-Transfer-Encoding: base64',
		'',
		'JVBERi0xLjQ=',
		'--b--',
		'',
	].join('\r\n');
	const recipients = ['b@x.com', 'c@y.com', 'd@z.com', 'hidden@example.net'];
	const contentKeys = (store: RealRedis) => store.keys('mta:{content}:data:*');

	beforeEach(async () => {
		await new Redis().flushall();
	});

	it('is the message its author wrote, without the Bcc list', async () => {
		const { reply, queue, receiptRedis } = await dataCall(message, auth, { recipients });
		expect(reply).toBeUndefined();
		expect(queue.add).toHaveBeenCalledTimes(4);
		for (const [{ data: job }] of queue.add.mock.calls) {
			const { signedBytes } = await prepareSignedMessage(job, composeConfig, receiptRedis as never);
			const raw = signedBytes.toString('latin1');
			expect(raw).toContain(
				message.replace('Bcc: hidden@example.net\r\n', '').split('\r\n\r\n')[1]
			);
			expect(raw).not.toMatch(/hidden@example\.net/);
			const parsed = parseMessage(raw);
			expect(parsed.from).toMatchObject({ value: [{ name: 'Ann Example' }] });
			expect(parsed.to).toMatchObject({ value: [{ address: 'b@x.com' }, { name: 'Cy' }] });
			expect(parsed.cc).toMatchObject({ value: [{ address: 'd@z.com' }] });
			expect(parsed.replyTo).toMatchObject({ value: [{ address: 'team@brand.com' }] });
			expect(parsed).toMatchObject({ messageId: '<own@brand.com>', inReplyTo: '<parent@x.com>' });
			expect(parsed.references).toEqual(['<root@x.com>', '<parent@x.com>']);
			expect(parsed.text).toBe('1 < 2 & done');
			expect(parsed.html).toBe(false);
			expect(parsed.attachments[0]).toMatchObject({ filename: 'offer.pdf' });
			expect(parsed.attachments[0]!.content.toString()).toBe('%PDF-1.4');
		}
	});

	it.each([
		['blank lines before the header', '\r\n\r\n'],
		['a bare line end in the header', 'X-A: 1\r'],
	])('is the message that was checked, with %s', async (_label, before) => {
		const keyed = `${before}X-Owlat-Idempotency-Key: key-1\r\n${message}`;
		const { onData, queue, receiptRedis } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth },
			mailFrom: { address: 'ann@brand.com' },
			rcptTo: [{ address: 'b@x.com' }],
		});
		expect(await onData(Buffer.from(keyed), session as never)).toBeUndefined();
		const job = queue.add.mock.calls[0]![0].data;
		expect(job.subject).toBe('files');
		const { signedBytes } = await prepareSignedMessage(job, composeConfig, receiptRedis as never);
		expect(parseMessage(signedBytes).subject).toBe('files');
		expect(
			await onData(Buffer.from(keyed.replace('1 < 2', '1 < 3')), session as never)
		).toMatchObject({ code: 554, enhanced: '5.5.4' });
	});

	it('is stored once, until the last recipient is settled', async () => {
		const { queue, receiptRedis } = await dataCall(message, auth, { recipients });
		const jobs = queue.add.mock.calls.map(([options]) => options.data);
		expect(new Set(jobs.map((job) => job.contentId)).size).toBe(1);
		const store = receiptRedis as unknown as RealRedis;
		for (const job of jobs) {
			expect(await contentKeys(store)).toHaveLength(1);
			await releaseJobContent(store, job);
		}
		expect(await contentKeys(store)).toEqual([]);
	});

	it('is not stored again for a retry after every recipient was delivered', async () => {
		const { queue, receiptRedis, onData } = acceptingDataHarness();
		const session = makeSession({
			authenticated: true,
			state: { auth },
			mailFrom: { address: 'ann@brand.com' },
			rcptTo: [{ address: 'b@x.com' }],
		});
		expect(await onData(Buffer.from(message), session as never)).toBeUndefined();
		const store = receiptRedis as unknown as RealRedis;
		await releaseJobContent(store, queue.add.mock.calls[0]![0].data);
		expect(await onData(Buffer.from(message), session as never)).toBeUndefined();
		expect(await contentKeys(store)).toEqual([]);
	});

	describe('submitted again after the MTA died between the reservation and the queue', () => {
		const sessionTo = (to: string[]) =>
			makeSession({
				authenticated: true,
				state: { auth },
				mailFrom: { address: 'ann@brand.com' },
				rcptTo: to.map((address) => ({ address })),
			});

		/** Reservations exist for every recipient; the queue holds only the jobs of `queuedFor`. */
		async function crashedSubmission(to: string[], queuedFor: string[] = []) {
			const harness = acceptingDataHarness();
			const { queue, queued, receiptRedis, onData } = harness;
			expect(await onData(Buffer.from(message), sessionTo(to) as never)).toBeUndefined();
			const jobs = queue.add.mock.calls.map(([options]) => options);
			for (const { data, jobId } of jobs) {
				if (!queuedFor.includes(data.to)) queued.delete(jobId!);
				expect(await receiptRedis.get(`mta:work-attempts:${jobId}`)).toContain('"reserved"');
			}
			queue.add.mockClear();
			return { ...harness, store: receiptRedis as unknown as RealRedis, jobs };
		}

		it('is accepted and queued once, under the same job id', async () => {
			const { onData, queue, store, jobs } = await crashedSubmission(['b@x.com']);
			const { jobId } = jobs[0]!;
			await store.pexpire(`mta:work-attempts:${jobId}`, 60_000);
			expect(await onData(Buffer.from(message), sessionTo(['b@x.com']) as never)).toBeUndefined();
			expect(queue.add).toHaveBeenCalledOnce();
			expect(queue.add.mock.calls[0]![0].jobId).toBe(jobId);
			// The worker needs the receipt, however long the job waits for it.
			expect(await store.pttl(`mta:work-attempts:${jobId}`)).toBeGreaterThan(60_000);

			expect(await onData(Buffer.from(message), sessionTo(['b@x.com']) as never)).toBeUndefined();
			expect(queue.add).toHaveBeenCalledOnce();
		});

		it('is queued only for the recipients whose job is missing', async () => {
			const { onData, queue } = await crashedSubmission(recipients, ['b@x.com', 'd@z.com']);
			expect(await onData(Buffer.from(message), sessionTo(recipients) as never)).toBeUndefined();
			expect(queue.add.mock.calls.map(([{ data }]) => data.to)).toEqual([
				'c@y.com',
				'hidden@example.net',
			]);
		});

		it('is stored again when the content of the first try is gone', async () => {
			const { onData, queue, store, jobs } = await crashedSubmission(['b@x.com']);
			await releaseJobContent(store, jobs[0]!.data);
			expect(await contentKeys(store)).toEqual([]);

			expect(await onData(Buffer.from(message), sessionTo(['b@x.com']) as never)).toBeUndefined();
			const job = queue.add.mock.calls[0]![0].data;
			const { signedBytes } = await prepareSignedMessage(job, composeConfig, store as never);
			expect(parseMessage(signedBytes)).toMatchObject({ text: '1 < 2 & done' });
		});

		it('is deferred, and not queued, while the queue cannot be read', async () => {
			const { onData, queue } = await crashedSubmission(['b@x.com']);
			queue.getJob.mockRejectedValueOnce(new Error('Connection is closed.'));
			expect(await onData(Buffer.from(message), sessionTo(['b@x.com']) as never)).toMatchObject({
				code: 451,
			});
			expect(queue.add).not.toHaveBeenCalled();
		});

		it('is deferred when the queue does not take the job this time either', async () => {
			const { onData, queue } = await crashedSubmission(['b@x.com']);
			queue.add.mockRejectedValueOnce(new Error('queue unavailable'));
			expect(await onData(Buffer.from(message), sessionTo(['b@x.com']) as never)).toMatchObject({
				code: 451,
			});
			expect(await onData(Buffer.from(message), sessionTo(['b@x.com']) as never)).toBeUndefined();
			expect(queue.add).toHaveBeenCalledTimes(2);
		});
	});

	it('is refused, not cut down, when a file must not go out', async () => {
		checkFile.mockResolvedValueOnce('Malware detected: Ünsafe');
		const { reply, queue, receiptRedis } = await dataCall(message, auth, { recipients });
		expect(checkFile).toHaveBeenCalledWith('offer.pdf', Buffer.from('%PDF-1.4'));
		expect(reply).toMatchObject({ code: 554, enhanced: '5.7.1' });
		expect(reply?.text).toBe('Attachment "offer.pdf" refused: Malware detected: ?nsafe');
		expect(queue.add).not.toHaveBeenCalled();
		expect(await contentKeys(receiptRedis as unknown as RealRedis)).toEqual([]);
	});

	it('gets the date of its job when the client sent none, for each attempt', async () => {
		const { queue, receiptRedis } = await dataCall(message, auth, { recipients: ['b@x.com'] });
		const job = queue.add.mock.calls[0]![0].data;
		const compose = () => prepareSignedMessage(job, composeConfig, receiptRedis as never);
		const first = (await compose()).signedBytes.toString('latin1');
		expect(first.match(/^Date: .* \+0000\r$/gm)).toEqual([
			`Date: ${new Date(job.firstEnqueuedAt!).toUTCString().replace('GMT', '+0000')}\r`,
		]);
		expect((await compose()).signedBytes.toString('latin1')).toBe(first);
	});

	it('is deferred with a reason while the message store is full', async () => {
		await new Redis().set('mta:{content}:total', String(CONTENT_STORE_MAX_BYTES));
		const { reply, queue } = await dataCall(message, auth, { recipients });
		expect(reply).toMatchObject({ code: 452, enhanced: '4.3.1' });
		expect(queue.add).not.toHaveBeenCalled();
	});
});

describe('submission from a mailbox whose domain this MTA signs', () => {
	const postbox = {
		mailboxId: 'mb1',
		mailboxAddress: 'desk@brand.example',
		appPasswordId: 'ap1',
		userId: 'u1',
	};
	const mime = 'From: desk@brand.example\r\nTo: friend@x.example\r\nSubject: hi\r\n\r\nbody\r\n';
	const composeConfig = {
		returnPathDomain: 'bounces.example.com',
		mtaSecret: 'test-mta-secret-at-least-32-bytes-long!!',
	} as MtaConfig;

	beforeEach(async () => {
		// ioredis-mock instances share one store: no key may survive a test.
		await new Redis().flushall();
		clearDkimCache();
	});

	it('binds the requirement the credential check answered onto the session', async () => {
		verifyAppPasswordMock.mockResolvedValue({
			organizationId: 'org1',
			mailboxId: 'mb1',
			appPasswordId: 'ap1',
			userId: 'u1',
			requireDkimSignature: true,
		});
		const { session } = await authCall({ username: 'desk@brand.example', password: 'app-pass' });
		expect(session.state.auth?.postbox?.requireDkimSignature).toBe(true);
	});

	it('is held while the key is missing and goes out signed once it exists', async () => {
		const { reply, queue, receiptRedis } = await dataCall(mime, {
			organizationId: 'org1',
			credentialName: 'postbox:desk@brand.example',
			postbox: { ...postbox, requireDkimSignature: true },
		});
		// Accepted for delivery: the hold happens in the queue, not at DATA.
		expect(reply).toBeUndefined();
		const job = queue.add.mock.calls[0]![0].data;
		expect(job.requireDkimSignature).toBe(true);

		const ctx = { job, domain: 'x.example', fromDomain: 'brand.example' } as never;
		const held = await dkimSignaturePhase.run({ redis: receiptRedis } as never, ctx);
		expect(held).toMatchObject({ kind: 'defer', bounceCause: 'sender' });
		await expect(
			prepareSignedMessage(job, composeConfig, receiptRedis as never)
		).rejects.toBeInstanceOf(DkimSignatureUnavailableError);

		const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
		const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
		await setDkimKey(receiptRedis as never, 'brand.example', 's1', pem, 'org1');

		const released = await dkimSignaturePhase.run({ redis: receiptRedis } as never, ctx);
		expect(released.kind).toBe('continue');
		const { signedBytes } = await prepareSignedMessage(job, composeConfig, receiptRedis as never);
		expect(signedBytes.toString('latin1')).toMatch(/^DKIM-Signature: .*d=brand\.example;/m);
	});

	it('goes out as before when the domain is not one this MTA signs', async () => {
		const { reply, queue, receiptRedis } = await dataCall(mime, {
			organizationId: 'org1',
			credentialName: 'postbox:desk@brand.example',
			postbox,
		});
		expect(reply).toBeUndefined();
		const job = queue.add.mock.calls[0]![0].data;
		expect(job).not.toHaveProperty('requireDkimSignature');

		const ctx = { job, domain: 'x.example', fromDomain: 'brand.example' } as never;
		expect((await dkimSignaturePhase.run({ redis: receiptRedis } as never, ctx)).kind).toBe(
			'continue'
		);
		const { signedBytes } = await prepareSignedMessage(job, composeConfig, receiptRedis as never);
		expect(signedBytes.toString('latin1')).not.toMatch(/^DKIM-Signature:/m);
	});
});

describe('submission authenticate — per-IP brute-force throttle', () => {
	let liveRedis: RealRedis;
	const throttleConfig = {
		apiKey: 'master-secret-key',
		submissionMaxAuthFailuresPerIp: 3,
	} as MtaConfig;

	function authCallIp(
		auth: { username?: string; password?: string },
		remoteIp: string,
		r: RealRedis
	) {
		return authCall(auth, { remoteAddress: remoteIp }, r, throttleConfig);
	}

	const authKey = (ip: string) => `mta:submission:authfail:${ip}`;

	beforeEach(() => {
		liveRedis = new Redis() as unknown as RealRedis;
	});

	it('records a failure when the MASTER key is wrong', async () => {
		expect(await liveRedis.get(authKey('1.2.3.4'))).toBeNull();
		const { outcome } = await authCallIp(
			{ username: 'x', password: 'not-the-master' },
			'1.2.3.4',
			liveRedis
		);
		expect(outcome.ok).toBe(false);
		expect(await liveRedis.get(authKey('1.2.3.4'))).toBe('1');
	});

	it('records a failure when an org credential lookup misses', async () => {
		lookupCredentialMock.mockResolvedValue(null);
		const { outcome } = await authCallIp(
			{ username: 'x', password: 'wrong-org-key' },
			'9.9.9.9',
			liveRedis
		);
		expect(outcome.ok).toBe(false);
		expect(await liveRedis.get(authKey('9.9.9.9'))).toBe('1');
	});

	it('throttles AUTH once the per-IP failure budget is exhausted — reply-identical to a wrong secret', async () => {
		// Burn the budget (3 failures).
		for (let i = 0; i < 3; i++) {
			const { outcome } = await authCallIp(
				{ username: 'x', password: 'nope' },
				'5.5.5.5',
				liveRedis
			);
			expect(outcome.ok).toBe(false);
		}
		// The 4th attempt is refused by the throttle BEFORE comparing the secret —
		// even the correct master key is rejected while locked out, and the outcome
		// is byte-identical to a normal rejection (no auth oracle).
		const { outcome } = await authCallIp(
			{ username: 'x', password: 'master-secret-key' },
			'5.5.5.5',
			liveRedis
		);
		expect(outcome).toEqual({ ok: false });
	});

	it('keeps the failure budget across a successful auth from the same IP', async () => {
		const tenFailureBudget = { ...throttleConfig, submissionMaxAuthFailuresPerIp: 10 };
		const attempt = (password: string) =>
			authCall(
				{ username: 'x', password },
				{ remoteAddress: '7.7.7.7' },
				liveRedis,
				tenFailureBudget
			);
		for (let i = 0; i < 9; i++) {
			expect((await attempt(`guess-${i}`)).outcome.ok).toBe(false);
		}
		expect((await attempt('master-secret-key')).outcome).toEqual({ ok: true, user: 'master' });
		expect((await attempt('guess-9')).outcome.ok).toBe(false);
		expect(await liveRedis.get(authKey('7.7.7.7'))).toBe('10');

		// The budget is spent: even the correct key is refused for the window.
		expect((await attempt('master-secret-key')).outcome).toEqual({ ok: false });
	});

	it('tracks failures per IP independently', async () => {
		for (let i = 0; i < 3; i++) {
			await authCallIp({ username: 'x', password: 'nope' }, '1.1.1.1', liveRedis);
		}
		// A different IP is still allowed to attempt (and succeed).
		const { outcome } = await authCallIp(
			{ username: 'x', password: 'master-secret-key' },
			'2.2.2.2',
			liveRedis
		);
		expect(outcome).toEqual({ ok: true, user: 'master' });
	});
});

describe('submission listener — TLS guard + connection limiting', () => {
	const queue = { add: vi.fn() } as unknown as Queue<EmailJob>;

	// The listener validates the PEM when it builds its secure context, so the
	// happy-path tests need real TLS material. Generate a throwaway pair once.
	let certPem: string;
	let keyPem: string;

	beforeAll(() => {
		const dir = mkdtempSync(join(tmpdir(), 'owlat-submission-test-'));
		try {
			execFileSync('openssl', [
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-keyout',
				join(dir, 'key.pem'),
				'-out',
				join(dir, 'cert.pem'),
				'-days',
				'1',
				'-nodes',
				'-subj',
				'/CN=mta.test',
			]);
			certPem = readFileSync(join(dir, 'cert.pem'), 'utf8');
			keyPem = readFileSync(join(dir, 'key.pem'), 'utf8');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const tlsConfig = (overrides: Partial<MtaConfig> = {}): MtaConfig =>
		({
			apiKey: 'master-secret-key',
			ehloHostname: 'mta.test',
			submissionTlsCert: certPem,
			submissionTlsKey: keyPem,
			submissionMaxClients: 200,
			submissionMaxConnectionsPerIp: 3,
			submissionMaxAuthFailuresPerIp: 10,
			...overrides,
		}) as MtaConfig;

	it('THROWS when the TLS cert is undefined', () => {
		expect(() =>
			createSubmissionServer(queue, redis, tlsConfig({ submissionTlsCert: undefined }))
		).toThrow(/SUBMISSION_TLS_CERT/);
	});

	it('THROWS when the TLS key is undefined', () => {
		expect(() =>
			createSubmissionServer(queue, redis, tlsConfig({ submissionTlsKey: undefined }))
		).toThrow(/SUBMISSION_TLS_KEY/);
	});

	it('THROWS when both cert and key are undefined', () => {
		expect(() =>
			createSubmissionServer(
				queue,
				redis,
				tlsConfig({ submissionTlsCert: undefined, submissionTlsKey: undefined })
			)
		).toThrow(/Refusing to start an insecure submission listener/);
	});

	it('does NOT silently cap via net.Server.maxConnections (over-cap must get a 421, not a socket destroy)', () => {
		// The old implementation set `raw.maxConnections`, which makes node destroy an
		// over-cap socket with NO banner — the client sees an abrupt TCP close instead
		// of smtp-server's `421 Too many connected clients`. The global cap is now the
		// listener's admission (see the wire-level 421 tests), so the raw silent cap
		// must be unset.
		const server = createSubmissionServer(queue, redis, tlsConfig());
		expect(server.raw.maxConnections).not.toBe(200);
	});
});

describe('submission onMailFrom — require-auth-before-MAIL gate', () => {
	it('refuses MAIL FROM with 530 5.7.0 until AUTH has succeeded, then accepts', () => {
		const onMailFrom = buildOnMailFrom();
		const addr = { address: 'x@y.com', params: {} };

		const refused = onMailFrom(addr, { authenticated: false, state: {} } as never) as SmtpReply;
		expect(refused).toMatchObject({ code: 530, enhanced: '5.7.0' });

		const accepted = onMailFrom(addr, { authenticated: true, state: {} } as never);
		expect(accepted).toBeUndefined();
	});
});

// ── Wire-level TLS gate tests ───────────────────────────────────────────────
//
// (1) The 587 listener refuses AUTH before STARTTLS (530) and never reaches the
//     credential check (RFC 3207 / RFC 4954 §4 / RFC 8314 §3.3); after STARTTLS
//     the master key authenticates (235). A CORRECT master key rejected with 530
//     (not 235) proves the credential path was never entered.
// (2) The implicit-TLS (465) listener is encrypted from the first byte (RFC 8314
//     §3.3/§7.3 preferred), serves its 220 banner + AUTH over TLS, and a plaintext
//     client cannot complete the handshake.
describe('submission TLS gate — wire-level', () => {
	const queue = { add: vi.fn() } as unknown as Queue<EmailJob>;
	let certPem: string;
	let keyPem: string;

	beforeAll(() => {
		const dir = mkdtempSync(join(tmpdir(), 'owlat-submission-tls-test-'));
		try {
			execFileSync('openssl', [
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-keyout',
				join(dir, 'key.pem'),
				'-out',
				join(dir, 'cert.pem'),
				'-days',
				'1',
				'-nodes',
				'-subj',
				'/CN=mta.test',
			]);
			certPem = readFileSync(join(dir, 'cert.pem'), 'utf8');
			keyPem = readFileSync(join(dir, 'key.pem'), 'utf8');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	const tlsConfig = (overrides: Partial<MtaConfig> = {}): MtaConfig =>
		({
			apiKey: 'master-secret-key',
			ehloHostname: 'mta.test',
			submissionTlsCert: certPem,
			submissionTlsKey: keyPem,
			submissionMaxClients: 200,
			submissionMaxConnectionsPerIp: 100,
			submissionMaxAuthFailuresPerIp: 100,
			...overrides,
		}) as MtaConfig;

	async function boot(listener: SmtpListener): Promise<number> {
		await listener.listen(0, '127.0.0.1');
		return (listener.address() as AddressInfo).port;
	}

	type Conn = net.Socket | tls.TLSSocket;

	/** Read until a complete SMTP reply arrives (final line is `NNN<space>`). */
	function readReply(conn: Conn): Promise<string> {
		return new Promise((resolve, reject) => {
			let buf = '';
			const onData = (chunk: Buffer) => {
				buf += chunk.toString('utf8');
				const lines = buf.split('\r\n').filter(Boolean);
				const last = lines[lines.length - 1];
				if (last && /^\d{3} /.test(last)) {
					cleanup();
					resolve(buf);
				}
			};
			const onErr = (err: Error) => {
				cleanup();
				reject(err);
			};
			const cleanup = () => {
				conn.off('data', onData);
				conn.off('error', onErr);
			};
			conn.on('data', onData);
			conn.on('error', onErr);
		});
	}

	function send(conn: Conn, line: string): void {
		conn.write(`${line}\r\n`);
	}

	const plainAuth = (user: string, pass: string): string =>
		Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');

	it('587: refuses AUTH before STARTTLS (530) without reaching the credential check, then authenticates after STARTTLS', async () => {
		const server = createSubmissionServer(queue, new Redis() as unknown as RealRedis, tlsConfig());
		const port = await boot(server);
		try {
			const sock = net.connect(port, '127.0.0.1');
			await new Promise<void>((res) => sock.once('connect', () => res()));

			// 220 greeting (plaintext channel pre-STARTTLS).
			expect(await readReply(sock)).toMatch(/^220 /);

			send(sock, 'EHLO client.test');
			const ehlo = await readReply(sock);
			expect(ehlo).toMatch(/250[ -]/);
			// STARTTLS must be advertised since we connect over plaintext.
			expect(ehlo).toMatch(/STARTTLS/);
			expect(ehlo).toMatch(/\bXOWLATID\b/);
			expect(ehlo).toMatch(/\bXOWLATDEDUP\b/);

			// AUTH PLAIN with the CORRECT master key — but BEFORE STARTTLS. The
			// listener must refuse it with 530 (encryption required) and never run
			// the credential check (a reached-and-correct key would be 235).
			send(sock, `AUTH PLAIN ${plainAuth('master', 'master-secret-key')}`);
			const preAuthReply = await readReply(sock);
			expect(preAuthReply).toMatch(/^530 /);
			expect(preAuthReply).toMatch(/Must issue a STARTTLS command first/i);

			// Upgrade the channel: STARTTLS → 220, then wrap the socket in TLS.
			send(sock, 'STARTTLS');
			expect(await readReply(sock)).toMatch(/^220 /);

			const secure = tls.connect({ socket: sock, rejectUnauthorized: false });
			await new Promise<void>((res, rej) => {
				secure.once('secureConnect', () => res());
				secure.once('error', rej);
			});

			// Re-EHLO over the encrypted channel, then AUTH the master key → 235.
			send(secure, 'EHLO client.test');
			expect(await readReply(secure)).toMatch(/250[ -]/);

			send(secure, `AUTH PLAIN ${plainAuth('master', 'master-secret-key')}`);
			expect(await readReply(secure)).toMatch(/^235 /);

			secure.destroy();
		} finally {
			await server.close();
		}
	});

	// The require-auth-before-MAIL gate on the wire: over the secured channel, MAIL
	// FROM before AUTH is refused 530 5.7.0 (submission never relays unauthenticated);
	// after a successful 235 the very same MAIL FROM is accepted 250. Exercises the
	// live onMailFrom hook, not buildOnData's defense-in-depth 530.
	it('587: refuses MAIL FROM before AUTH (530), accepts it after AUTH (250)', async () => {
		const server = createSubmissionServer(queue, new Redis() as unknown as RealRedis, tlsConfig());
		const port = await boot(server);
		try {
			const sock = net.connect(port, '127.0.0.1');
			await new Promise<void>((res) => sock.once('connect', () => res()));
			expect(await readReply(sock)).toMatch(/^220 /);

			send(sock, 'EHLO client.test');
			expect(await readReply(sock)).toMatch(/250[ -]/);

			send(sock, 'STARTTLS');
			expect(await readReply(sock)).toMatch(/^220 /);

			const secure = tls.connect({ socket: sock, rejectUnauthorized: false });
			await new Promise<void>((res, rej) => {
				secure.once('secureConnect', () => res());
				secure.once('error', rej);
			});

			send(secure, 'EHLO client.test');
			expect(await readReply(secure)).toMatch(/250[ -]/);

			// Secured but NOT authenticated: MAIL FROM must be refused 530 5.7.0.
			send(secure, 'MAIL FROM:<sender@brand.com>');
			const preAuth = await readReply(secure);
			expect(preAuth).toMatch(/^530 /);
			expect(preAuth).toMatch(/5\.7\.0/);

			// Authenticate, then the same MAIL FROM is accepted 250.
			send(secure, `AUTH PLAIN ${plainAuth('master', 'master-secret-key')}`);
			expect(await readReply(secure)).toMatch(/^235 /);

			send(secure, 'MAIL FROM:<sender@brand.com>');
			expect(await readReply(secure)).toMatch(/^250 /);

			secure.destroy();
		} finally {
			await server.close();
		}
	});

	it('587: answers a connection over submissionMaxClients with 421 4.7.0', async () => {
		const server = createSubmissionServer(
			queue,
			new Redis() as unknown as RealRedis,
			tlsConfig({ submissionMaxClients: 1 })
		);
		const port = await boot(server);
		const held = await Client.connect(port);
		try {
			held.write('EHLO client.test\r\n');
			await held.waitCode(250);
			const over = await Client.connect(port);
			await over.waitCode(220);
			await over.waitCode(421);
			await over.waitClose();
			expect(over.received).toContain(
				'421 4.7.0 Too many connected clients, try again in a moment\r\n'
			);
		} finally {
			held.end();
			await server.close();
		}
	});

	it('587: refuses the N+1th connection from one IP with 421 4.7.0 and releases every slot', async () => {
		// Own keyspace (ioredis-mock shares one per host:port), so another case's
		// late slot release cannot move this counter.
		const liveRedis = new Redis({ port: 16479 }) as unknown as RealRedis;
		const slots = watchSlotScripts(liveRedis);
		const server = createSubmissionServer(
			queue,
			liveRedis,
			tlsConfig({ submissionMaxConnectionsPerIp: 2 })
		);
		const port = await boot(server);
		const key = 'mta:submission:conn:127.0.0.1';
		const held = [await Client.connect(port), await Client.connect(port)];
		try {
			for (const c of held) {
				c.write('EHLO client.test\r\n');
				await c.waitCode(250);
			}
			expect(await liveRedis.get(key)).toBe('2');

			const over = await Client.connect(port);
			await over.waitCode(421);
			await over.waitClose();
			expect(over.received).toContain('421 4.7.0 Too many connections from your IP\r\n');
			// The refusal took no slot, and so gives none back.
			expect(await liveRedis.get(key)).toBe('2');

			for (const c of held) c.end();
			// One release per granted slot; the refused connection never held one.
			await slots.released(2);
			expect(await liveRedis.exists(key)).toBe(0);
		} finally {
			for (const c of held) c.end();
			await server.close();
		}
	});

	it('465: implicit TLS serves the 220 banner + AUTH over the encrypted channel', async () => {
		const server = createImplicitTlsSubmissionServer(
			queue,
			new Redis() as unknown as RealRedis,
			tlsConfig()
		);
		const port = await boot(server);
		try {
			const secure = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
			await new Promise<void>((res, rej) => {
				secure.once('secureConnect', () => res());
				secure.once('error', rej);
			});
			// The banner itself arrives over the already-encrypted channel.
			expect(secure.encrypted).toBe(true);
			expect(await readReply(secure)).toMatch(/^220 /);

			send(secure, 'EHLO client.test');
			expect(await readReply(secure)).toMatch(/250[ -]/);

			send(secure, `AUTH PLAIN ${plainAuth('master', 'master-secret-key')}`);
			expect(await readReply(secure)).toMatch(/^235 /);

			secure.destroy();
		} finally {
			await server.close();
		}
	});

	it('465: a plaintext client cannot complete the implicit-TLS handshake', async () => {
		const server = createImplicitTlsSubmissionServer(
			queue,
			new Redis() as unknown as RealRedis,
			tlsConfig()
		);
		const port = await boot(server);
		try {
			// Plaintext connect: the server speaks TLS from the first byte, so it
			// never emits a 220 SMTP banner. A plaintext EHLO is a malformed
			// ClientHello and the connection is torn down — no greeting.
			// Settled by the teardown; a listener that kept the socket open fails
			// on the runner's budget.
			const result = await new Promise<'no-banner' | 'banner'>((resolve) => {
				const sock = net.connect(port, '127.0.0.1');
				let sawBanner = false;
				sock.on('connect', () => send(sock, 'EHLO client.test'));
				sock.on('data', (chunk: Buffer) => {
					if (chunk.toString('utf8').startsWith('220 ')) sawBanner = true;
				});
				sock.on('error', () => {});
				sock.on('close', () => {
					resolve(sawBanner ? 'banner' : 'no-banner');
				});
			});
			expect(result).toBe('no-banner');
		} finally {
			await server.close();
		}
	});

	it('465: silent pre-handshake sockets consume and release the per-IP connection cap', async () => {
		const liveRedis = new Redis() as unknown as RealRedis;
		const slots = watchSlotScripts(liveRedis);
		const server = createImplicitTlsSubmissionServer(
			queue,
			liveRedis,
			tlsConfig({ submissionMaxConnectionsPerIp: 1 })
		);
		const port = await boot(server);
		const first = net.connect(port, '127.0.0.1');
		let second: net.Socket | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				first.once('connect', resolve);
				first.once('error', reject);
			});
			await slots.acquired(1);
			expect(await liveRedis.get('mta:submission:conn:127.0.0.1')).toBe('1');

			// The over-cap socket is destroyed before any handshake, possibly with a
			// reset. A listener that kept it open fails this on the runner's budget.
			second = net.connect(port, '127.0.0.1');
			await socketClosed(second);
			expect(await liveRedis.get('mta:submission:conn:127.0.0.1')).toBe('1');

			first.destroy();
			await slots.released(1);
			expect(await liveRedis.exists('mta:submission:conn:127.0.0.1')).toBe(0);
		} finally {
			first.destroy();
			second?.destroy();
			await server.close();
		}
	});

	it('465: the TLS handshake window is bounded at 30 s, not the 120 s node default', () => {
		// On 465 the handshake runs BEFORE any SMTP session, so the command idle
		// timer is not armed yet and this window is the only bound on a peer that
		// connects and then goes silent. Dropping `handshakeTimeoutMs` from
		// `submissionTls` would silently restore node's 120 s, during which an
		// unauthenticated peer pins a connection slot; nothing else in the listener
		// would notice, so the wiring is pinned here.
		//
		// Read back off the tls.Server rather than waited out (30 s of wall clock is
		// not a unit test). The teardown BEHAVIOUR this window drives is covered
		// end-to-end in `@owlat/smtp-listener`'s hostile suite with a short window.
		const server = createImplicitTlsSubmissionServer(
			queue,
			new Redis() as unknown as RealRedis,
			tlsConfig()
		);
		// Never listened, so nothing to close: the window is baked into the
		// tls.Server at construction, which is exactly the wiring under test.
		const raw = server.raw as unknown as Record<symbol, unknown>;
		const key = Object.getOwnPropertySymbols(server.raw).find(
			(sym) => sym.description === 'handshake-timeout'
		);
		// Fail loudly if node ever renames the slot, rather than passing vacuously.
		if (!key) throw new Error('node no longer stores the window under Symbol(handshake-timeout)');
		expect(raw[key]).toBe(30_000);
	});

	it('pins the SMTP command idle window to two minutes', () => {
		expect(SUBMISSION_COMMAND_TIMEOUT_MS).toBe(120_000);
	});
	it('waits for admission before starting a TLS handshake', async () => {
		const liveRedis = new Redis() as unknown as RealRedis;
		let decide!: (n: number) => void;
		let markAsked!: () => void;
		const admissionAsked = new Promise<void>((resolve) => {
			markAsked = resolve;
		});
		vi.spyOn(liveRedis, 'eval').mockImplementationOnce(
			() =>
				new Promise<number>((resolve) => {
					decide = resolve;
					markAsked();
				}) as never
		);
		const server = createImplicitTlsSubmissionServer(queue, liveRedis, tlsConfig());
		const port = await boot(server);
		const client = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false });
		client.on('error', () => {});
		let secured = false;
		let greeting = '';
		client.on('secureConnect', () => {
			secured = true;
		});
		const greeted = new Promise<void>((resolve) => {
			client.on('data', (chunk) => {
				greeting += chunk.toString();
				if (greeting.startsWith('220 ')) resolve();
			});
		});
		try {
			// The admission verdict is pending: the listener has not replayed the
			// TLS handler, so the client cannot be secured or greeted yet.
			await admissionAsked;
			expect(secured).toBe(false);
			expect(greeting).toBe('');
			decide(1);
			await greeted;
			expect(secured).toBe(true);
		} finally {
			decide?.(0);
			client.destroy();
			await server.close();
		}
	});
});
