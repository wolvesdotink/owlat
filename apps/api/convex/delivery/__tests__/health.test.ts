import { describe, it, expect } from 'vitest';
import { rollUpDeliveryHealth, type DeliveryHealthInputs } from '../health';
import {
	DELIVERY_HEALTH_EXPLANATIONS,
	DELIVERY_HEALTH_REASONS,
	type DeliveryHealthReason,
} from '../healthCopy';

/** A fully-healthy baseline: provider configured, all domains verified, low risk. */
const HEALTHY: DeliveryHealthInputs = {
	reputationRisk: 'low',
	domainStatuses: ['verified', 'verified'],
	canSend: true,
	mtaInfrastructure: null,
};

/**
 * One input per sentence the roll-up can say. The roll-up is printed on
 * translated surfaces, so every path names a catalog reason, never English.
 */
const REASON_PATHS: ReadonlyArray<{
	inputs: Partial<DeliveryHealthInputs>;
	level: 'ok' | 'warn' | 'error';
	reasonCode: DeliveryHealthReason;
	reasonParams?: Record<string, string>;
}> = [
	{ inputs: {}, level: 'ok', reasonCode: 'healthy' },
	{ inputs: { canSend: false }, level: 'error', reasonCode: 'no_provider' },
	{ inputs: { abuseStatus: 'suspended' }, level: 'error', reasonCode: 'sending_suspended' },
	{
		inputs: { abuseStatus: 'suspended', stopScope: 'marketing' },
		level: 'error',
		reasonCode: 'marketing_suspended',
	},
	{ inputs: { abuseStatus: 'banned' }, level: 'error', reasonCode: 'sending_banned' },
	{
		inputs: { streamsWithoutTransport: ['transactional'] },
		level: 'error',
		reasonCode: 'no_provider_transactional',
	},
	{
		inputs: { streamsWithoutTransport: ['campaign'] },
		level: 'error',
		reasonCode: 'no_provider_campaign',
	},
	{
		inputs: { streamsWithoutFeedback: ['campaign'] },
		level: 'error',
		reasonCode: 'feedback_missing_campaign',
	},
	{
		inputs: { streamsWithoutFeedback: ['transactional'] },
		level: 'warn',
		reasonCode: 'feedback_missing_transactional',
	},
	{
		inputs: {
			mtaInfrastructure: 'signing_held',
			heldSigningDomains: ['example.com', 'example.org'],
		},
		level: 'error',
		reasonCode: 'mta_signing_held',
		reasonParams: { domains: 'example.com, example.org' },
	},
	{
		inputs: { mtaInfrastructure: 'signing_held' },
		level: 'error',
		reasonCode: 'mta_signing_held_unnamed',
	},
	{ inputs: { mtaInfrastructure: 'degraded' }, level: 'error', reasonCode: 'mta_degraded' },
	{ inputs: { mtaInfrastructure: 'unreachable' }, level: 'error', reasonCode: 'mta_unreachable' },
	{ inputs: { mtaInfrastructure: 'stale' }, level: 'warn', reasonCode: 'mta_stale' },
	{
		inputs: {
			mtaInfrastructure: 'healthy',
			fullQueue: { refuses: 'bulk', waiting: 8_412, bulkWaiting: 8_300, limit: 8_000 },
		},
		level: 'warn',
		reasonCode: 'mta_queue_full_campaigns',
		reasonParams: { waiting: '8412', campaigns: '8300' },
	},
	{
		inputs: {
			mtaInfrastructure: 'healthy',
			fullQueue: { refuses: 'transactional', waiting: 9_050, bulkWaiting: 700, limit: 9_000 },
		},
		level: 'error',
		reasonCode: 'mta_queue_full_transactional',
		reasonParams: { waiting: '9050', campaigns: '700' },
	},
	{
		inputs: {
			mtaInfrastructure: 'healthy',
			fullQueue: { refuses: 'all', waiting: 10_001, bulkWaiting: 8_000, limit: 10_000 },
		},
		level: 'error',
		reasonCode: 'mta_queue_full',
		reasonParams: { waiting: '10001', campaigns: '8000' },
	},
	{ inputs: { mtaInfrastructure: 'unchecked' }, level: 'warn', reasonCode: 'mta_unchecked' },
	{ inputs: { sendingIps: 'all_held' }, level: 'error', reasonCode: 'ips_all_held' },
	{ inputs: { sendingIps: 'some_held' }, level: 'warn', reasonCode: 'ips_some_held' },
	{
		inputs: { domainStatuses: ['verified', 'failed'] },
		level: 'error',
		reasonCode: 'domain_failed',
	},
	{ inputs: { domainStatuses: [] }, level: 'error', reasonCode: 'no_domain' },
	{
		inputs: { domainStatuses: ['pending', 'registering'] },
		level: 'error',
		reasonCode: 'no_verified_domain',
	},
	{
		inputs: { domainStatuses: ['verified', 'pending'] },
		level: 'warn',
		reasonCode: 'domain_pending',
	},
	{ inputs: { transactionalSender: 'missing' }, level: 'error', reasonCode: 'sender_missing' },
	{
		inputs: { transactionalSender: 'unverified' },
		level: 'error',
		reasonCode: 'sender_unverified',
	},
	{ inputs: { isWarmupHalted: true }, level: 'warn', reasonCode: 'warmup_halted' },
	{ inputs: { reputationRisk: 'critical' }, level: 'error', reasonCode: 'reputation_critical' },
	{ inputs: { reputationRisk: 'high' }, level: 'warn', reasonCode: 'reputation_high' },
	{ inputs: { reputationRisk: 'medium' }, level: 'warn', reasonCode: 'reputation_medium' },
];

describe('rollUpDeliveryHealth', () => {
	it.each(REASON_PATHS)('names $reasonCode as a code ($level)', (path) => {
		expect(rollUpDeliveryHealth({ ...HEALTHY, ...path.inputs })).toEqual({
			level: path.level,
			reasonCode: path.reasonCode,
			...(path.reasonParams ? { reasonParams: path.reasonParams } : {}),
		});
	});

	it('reaches every reason in the catalog, and no other', () => {
		const reached = new Set(REASON_PATHS.map((path) => path.reasonCode));
		expect([...reached].sort()).toEqual([...DELIVERY_HEALTH_REASONS].sort());
	});

	it('returns no English sentence for a client to print', () => {
		for (const path of REASON_PATHS) {
			expect(rollUpDeliveryHealth({ ...HEALTHY, ...path.inputs })).not.toHaveProperty('reason');
		}
	});

	it('treats no-activity reputation (null) as ok', () => {
		expect(rollUpDeliveryHealth({ ...HEALTHY, reputationRisk: null }).level).toBe('ok');
	});

	it('warns on a registering domain next to a verified one', () => {
		expect(
			rollUpDeliveryHealth({ ...HEALTHY, domainStatuses: ['verified', 'registering'] }).level
		).toBe('warn');
	});

	it('treats ready sending IPs as ok', () => {
		expect(rollUpDeliveryHealth({ ...HEALTHY, sendingIps: 'ready' }).level).toBe('ok');
	});

	it.each<{
		cause: Partial<DeliveryHealthInputs>;
		refuses?: 'bulk';
		reasonCode: DeliveryHealthReason;
	}>([
		{ cause: { mtaInfrastructure: 'degraded' }, reasonCode: 'mta_degraded' },
		{ cause: { mtaInfrastructure: 'signing_held' }, reasonCode: 'mta_signing_held_unnamed' },
		{ cause: { sendingIps: 'all_held' }, reasonCode: 'ips_all_held' },
		{ cause: { sendingIps: 'some_held' }, refuses: 'bulk', reasonCode: 'ips_some_held' },
		{ cause: { isWarmupHalted: true }, refuses: 'bulk', reasonCode: 'warmup_halted' },
	])('names $reasonCode before the queue it fills', ({ cause, refuses, reasonCode }) => {
		const inputs: DeliveryHealthInputs = {
			...HEALTHY,
			mtaInfrastructure: 'healthy',
			fullQueue: { refuses: refuses ?? 'all', waiting: 10_001, bulkWaiting: 0, limit: 10_000 },
			...cause,
		};
		expect(rollUpDeliveryHealth(inputs).reasonCode).toBe(reasonCode);
	});

	// --- worst-of across dimensions ---
	it('takes the worst level across all inputs', () => {
		const r = rollUpDeliveryHealth({
			reputationRisk: 'high',
			domainStatuses: ['failed'],
			canSend: true,
			mtaInfrastructure: null,
		});
		expect(r).toEqual({ level: 'error', reasonCode: 'domain_failed' });
	});

	it('resolves same-severity ties to the provider first (most actionable)', () => {
		// provider error AND reputation critical are both errors: provider wins the reason.
		const r = rollUpDeliveryHealth({
			reputationRisk: 'critical',
			domainStatuses: ['verified'],
			canSend: false,
			mtaInfrastructure: null,
		});
		expect(r).toEqual({ level: 'error', reasonCode: 'no_provider' });
	});

	it('names a suspension before every other error, since nothing sends until it is lifted', () => {
		const r = rollUpDeliveryHealth({
			reputationRisk: 'critical',
			domainStatuses: ['failed'],
			canSend: false,
			mtaInfrastructure: null,
			abuseStatus: 'suspended',
		});
		expect(r).toEqual({ level: 'error', reasonCode: 'sending_suspended' });
	});

	it('adds nothing for a warned status, which still sends', () => {
		expect(rollUpDeliveryHealth({ ...HEALTHY, abuseStatus: 'warned' })).toEqual({
			level: 'ok',
			reasonCode: 'healthy',
		});
	});
});

describe('DELIVERY_HEALTH_EXPLANATIONS', () => {
	it('explains every reason the roll-up can name, and no other', () => {
		expect(Object.keys(DELIVERY_HEALTH_EXPLANATIONS).sort()).toEqual(
			[...DELIVERY_HEALTH_REASONS].sort()
		);
	});

	it.each([...DELIVERY_HEALTH_REASONS])('words %s as one sentence', (reason) => {
		const { sentence } = DELIVERY_HEALTH_EXPLANATIONS[reason];
		expect(sentence.trim()).toBe(sentence);
		expect(sentence).toMatch(/^[A-Z].*\.$/);
		// One sentence: no full stop before the last character.
		expect(sentence.slice(0, -1)).not.toMatch(/\.\s/);
	});

	it('says a suspension may lift by itself, and that a platform admin can lift it', () => {
		const { sentence } = DELIVERY_HEALTH_EXPLANATIONS.sending_suspended;
		expect(sentence).toContain('lifts by itself');
		expect(sentence).toContain('a platform admin of this instance can lift it');
		expect(sentence).not.toContain('until a platform admin');
	});

	it('points every problem at a page in the app, and a healthy verdict at none', () => {
		for (const reason of DELIVERY_HEALTH_REASONS) {
			const { fix } = DELIVERY_HEALTH_EXPLANATIONS[reason];
			if (reason === 'healthy') {
				expect(fix).toBeNull();
				continue;
			}
			expect(fix?.route).toMatch(/^\/dashboard\//);
		}
	});
});
