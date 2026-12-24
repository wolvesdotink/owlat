/**
 * What a receiver's refusal becomes, from the bytes on the wire to the reduced
 * outcome: `sendToMx` over the real pool and the real @owlat/smtp-client against
 * a loopback MX. The dispatch tests write the reply text into the result by hand,
 * so only this suite notices when the client stops passing it on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Redis from 'ioredis-mock';
import type * as MtaStsModule from '../mtaSts.js';

vi.mock('../mxResolver.js', () => ({
	resolveMxDestination: vi.fn().mockResolvedValue({
		status: 'deliverable',
		source: 'mx',
		hosts: [{ exchange: '127.0.0.1', priority: 0 }],
	}),
}));
vi.mock('../mtaSts.js', async (importOriginal) => {
	const actual = await importOriginal<typeof MtaStsModule>();
	return {
		...actual,
		getStsTlsOptions: vi.fn().mockResolvedValue({
			requireTLS: false,
			rejectUnauthorized: false,
			allowedMxHosts: [],
			policyMode: 'none',
		}),
	};
});
vi.mock('../dkim.js', () => ({
	getDkimOptions: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../bounce/verp.js', () => ({
	buildVerpAddress: vi.fn().mockReturnValue('bounce+encoded@bounces.owlat.com'),
}));
vi.mock('../../queue/groups.js', () => ({
	extractDomain: vi.fn().mockReturnValue('recipient.test'),
	buildGroupKey: vi.fn((pool: string, domain: string) => `${pool}:${domain}`),
}));
vi.mock('../../monitoring/logger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sendToMx } from '../sender.js';
import { pool } from '../connectionPool.js';
import { classifyResult, reduce } from '../../dispatch/outcome.js';
import { dispatchOutcomeCause } from '../../intelligence/bounceCause.js';
import type { AttemptCtx } from '../../dispatch/types.js';
import {
	type ServerProbe,
	type StartServerOptions,
	startServer,
	stopServer,
	createJob,
	createConfig,
} from './loopbackMxHarness.js';

describe('a refusal on the wire', () => {
	let redis: InstanceType<typeof Redis>;
	let probe: ServerProbe | undefined;

	beforeEach(async () => {
		redis = new Redis();
		await redis.flushall();
		const realAcquire = pool.acquire.bind(pool);
		vi.spyOn(pool, 'acquire').mockImplementation((mxHost, bindIp, options) =>
			realAcquire(mxHost, bindIp, { ...options, port: probe!.port })
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await pool.closeAll(500);
		if (probe) await stopServer(probe.server);
		probe = undefined;
	});

	async function refusedWith(refuse: NonNullable<StartServerOptions['refuse']>) {
		probe = await startServer({ advertiseStartTls: false, refuse });
		const job = createJob();
		const outcome = classifyResult(await sendToMx(job, createConfig(), redis, '127.0.0.1'));
		if (outcome.kind !== 'deferred' && outcome.kind !== 'hard_bounce') {
			throw new Error(`expected a refusal, got ${outcome.kind}`);
		}
		const ctx: AttemptCtx = {
			job,
			domain: 'recipient.test',
			destination: {
				recipientDomain: 'recipient.test',
				providerKey: 'other',
				throttleKey: 'recipient.test',
				mx: {
					status: 'deliverable',
					source: 'mx',
					hosts: [{ exchange: '127.0.0.1', priority: 0 }],
				},
				daneDiscoveryAuthenticated: false,
			},
			fromDomain: 'owlat.com',
			pool: 'transactional',
			dedicatedIp: undefined,
			ip: '127.0.0.1',
			eligibilityGeneration: 1,
			providerVolumePressure: 0,
			utcDate: '2026-03-01',
			durationMs: 1,
		};
		const { effects, defer } = reduce(outcome, ctx);
		return {
			category: outcome.classification.category,
			cause: dispatchOutcomeCause(outcome),
			retried: defer !== undefined,
			suppressed: effects.some((effect) => effect.kind === 'suppress_recipient'),
		};
	}

	it.each([
		{
			at: 'data',
			code: 421,
			text: '4.7.0 This message is suspicious due to the very low reputation of the sending domain. To best protect our users from spam, the message has been blocked.',
		},
		{
			at: 'rcpt',
			code: 450,
			text: '4.7.1 Service unavailable; client host [192.0.2.1] blocked using zen.spamhaus.org',
		},
	] as const)('retries a temporary block ($code at $at)', async (refuse) => {
		expect(await refusedWith(refuse)).toEqual({
			category: 'content_rejected',
			cause: 'sender',
			retried: true,
			suppressed: false,
		});
	});

	it('ends a permanent GMX policy block and keeps the recipient', async () => {
		expect(
			await refusedWith({ at: 'data', code: 554, text: 'Reject due to policy restrictions.' })
		).toEqual({ category: 'policy_rejected', cause: 'sender', retried: false, suppressed: false });
	});

	it('suppresses an unknown user', async () => {
		expect(await refusedWith({ at: 'rcpt', code: 550, text: 'No such user here' })).toEqual({
			category: 'unknown',
			cause: 'recipient',
			retried: false,
			suppressed: true,
		});
	});
});
