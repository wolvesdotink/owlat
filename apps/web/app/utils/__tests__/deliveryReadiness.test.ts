import { describe, expect, it } from 'vitest';
import type { OutboundTransportFacts } from '@owlat/shared';
import {
	deriveDeliveryReadiness,
	readinessInputFromSources,
	type ReadinessDomainRow,
	type MailStream,
	type ReadinessGateKey,
	type ReadinessInput,
	type StreamTransportFacts,
} from '../deliveryReadiness';
import { summarizeDualArmAlignment, type ReadinessDualArmRow } from '../dualArmAlignment';
import { createTestI18n, localizedWith } from '~/__tests__/i18n';

/**
 * The gates are built outside a component, so every headline, detail and action
 * label is a catalog key plus what it interpolates. Rendering them through the
 * real English catalog keeps these assertions on the sentence a person reads —
 * and a server-authored detail, which rides through as itself, still resolves.
 */
const { t } = createTestI18n().global;
const localized = localizedWith(t);

/** A fully-ready instance; override one fact at a time to exercise each gate. */
function input(overrides: Partial<ReadinessInput> = {}): ReadinessInput {
	return {
		transportConfigured: true,
		hasDomains: true,
		domainVerified: true,
		authComplete: true,
		authMissing: [],
		...overrides,
	};
}

function gate(readiness: ReturnType<typeof deriveDeliveryReadiness>, key: ReadinessGateKey) {
	const found = readiness.gates.find((g) => g.key === key);
	if (!found) throw new Error(`missing gate ${key}`);
	return found;
}

describe('deriveDeliveryReadiness — overall level', () => {
	it('is ready only when transport, a verified domain and full auth are all present', () => {
		const r = deriveDeliveryReadiness(input());
		expect(r.level).toBe('ready');
		expect(r.canSend).toBe(true);
		expect(r.tone).toBe('success');
		expect(localized(r.headline)).toBe('Ready to send');
	});

	it('is blocked with no transport (the hard gate) — canSend false, red', () => {
		const r = deriveDeliveryReadiness(input({ transportConfigured: false }));
		expect(r.level).toBe('blocked');
		expect(r.canSend).toBe(false);
		expect(r.tone).toBe('error');
	});

	it('is blocked when the transport is set but no domain is verified', () => {
		const r = deriveDeliveryReadiness(
			input({ domainVerified: false, hasDomains: true, authComplete: false, authMissing: ['DKIM'] })
		);
		expect(r.level).toBe('blocked');
		expect(r.canSend).toBe(false);
	});

	it('is incomplete when it CAN send but authentication is unfinished', () => {
		const r = deriveDeliveryReadiness(input({ authComplete: false, authMissing: ['DMARC'] }));
		expect(r.level).toBe('incomplete');
		expect(r.canSend).toBe(true);
		expect(r.tone).toBe('warning');
		expect(localized(r.headline)).toBe('Ready to send — finish setup');
	});
});

describe('deriveDeliveryReadiness — transport gate', () => {
	it('is ready and action-free when configured', () => {
		const g = gate(deriveDeliveryReadiness(input()), 'transport');
		expect(g.status).toBe('ready');
		expect(g.tone).toBe('success');
		expect(g.actionHref).toBeNull();
	});

	it('is attention with a fix link to the transport editor when unset', () => {
		const g = gate(deriveDeliveryReadiness(input({ transportConfigured: false })), 'transport');
		expect(g.status).toBe('attention');
		expect(g.tone).toBe('error');
		expect(g.actionHref).toBe('/dashboard/admin/delivery/transport');
	});
});

describe('deriveDeliveryReadiness — domain gate', () => {
	it('is ready when a domain is verified', () => {
		expect(gate(deriveDeliveryReadiness(input()), 'domain').status).toBe('ready');
	});

	it('is attention with an add-domain link when none exists', () => {
		const g = gate(
			deriveDeliveryReadiness(
				input({ hasDomains: false, domainVerified: false, authComplete: false })
			),
			'domain'
		);
		expect(g.status).toBe('attention');
		expect(localized(g.actionLabel)).toBe('Add a domain');
		expect(g.actionHref).toBe('/dashboard/admin/delivery/domains');
	});

	it('is pending (waiting on DNS) when a domain exists but is unverified', () => {
		const g = gate(
			deriveDeliveryReadiness(
				input({ domainVerified: false, authComplete: false, authMissing: ['SPF'] })
			),
			'domain'
		);
		expect(g.status).toBe('pending');
		expect(localized(g.actionLabel)).toBe('Check verification');
	});
});

describe('deriveDeliveryReadiness — authentication gate', () => {
	it('stays neutral/pending before any domain exists (not red)', () => {
		const g = gate(
			deriveDeliveryReadiness(
				input({ hasDomains: false, domainVerified: false, authComplete: false })
			),
			'authentication'
		);
		expect(g.status).toBe('pending');
		expect(g.tone).toBe('neutral');
		expect(g.actionHref).toBeNull();
	});

	it('names the specific missing records, leaving DMARC to the marketing gate', () => {
		const g = gate(
			deriveDeliveryReadiness(
				input({ authComplete: false, authMissing: ['SPF', 'DKIM', 'DMARC'] })
			),
			'authentication'
		);
		expect(g.status).toBe('attention');
		expect(localized(g.detail)).toContain('SPF, DKIM');
		expect(localized(g.detail)).not.toContain('DMARC');
		expect(g.actionHref).toBe('/dashboard/admin/delivery/domains');
	});

	it('is ready when SPF, DKIM and DMARC are all present', () => {
		expect(gate(deriveDeliveryReadiness(input()), 'authentication').status).toBe('ready');
	});
});

describe('deriveDeliveryReadiness — summary', () => {
	it('leads with the first unfinished gate', () => {
		const r = deriveDeliveryReadiness(input({ transportConfigured: false }));
		expect(localized(r.summary)).toContain('No transport is configured');
	});

	it('gives an all-clear line when everything is ready', () => {
		expect(localized(deriveDeliveryReadiness(input()).summary)).toContain('can send');
	});
});

describe('deriveDeliveryReadiness — MTA-STS enforce gate', () => {
	it('leaves a ready instance untouched when the flag is unset (default)', () => {
		const r = deriveDeliveryReadiness(input());
		expect(r.level).toBe('ready');
		expect(r.gates.find((g) => g.key === 'mta-sts')).toBeUndefined();
	});

	it('warns (incomplete) when enforce is published without the record, even if sending is otherwise ready', () => {
		const r = deriveDeliveryReadiness(input({ mtaStsEnforceWithoutRecord: true }));
		expect(r.canSend).toBe(true);
		expect(r.level).toBe('incomplete');
		expect(r.tone).toBe('warning');
		const g = gate(r, 'mta-sts');
		expect(g.status).toBe('attention');
		expect(g.tone).toBe('warning');
		expect(g.actionHref).toBe('/dashboard/admin/delivery/domains');
		// The summary leads with the unfinished MTA-STS step.
		expect(localized(r.summary)).toContain('MTA-STS');
	});

	it('stays blocked (not merely incomplete) when the transport is also missing', () => {
		const r = deriveDeliveryReadiness(
			input({ transportConfigured: false, mtaStsEnforceWithoutRecord: true })
		);
		expect(r.level).toBe('blocked');
	});
});

describe('deriveDeliveryReadiness — sender-alignment gate', () => {
	it('leaves a ready instance untouched when the transport is aligned (default)', () => {
		const r = deriveDeliveryReadiness(input());
		expect(r.level).toBe('ready');
		expect(r.gates.find((g) => g.key === 'alignment')).toBeUndefined();
	});

	it('warns (incomplete) when the transport is misaligned, even if sending is otherwise ready', () => {
		const r = deriveDeliveryReadiness(
			input({
				transportMisaligned: true,
				misalignedDomains: ['acme.com'],
				alignmentReason: 'This relay signs as “sendgrid.net”, which isn’t part of “acme.com”.',
			})
		);
		expect(r.canSend).toBe(true);
		expect(r.level).toBe('incomplete');
		expect(r.tone).toBe('warning');
		const g = gate(r, 'alignment');
		expect(g.status).toBe('attention');
		expect(g.tone).toBe('warning');
		expect(g.actionHref).toBe('/dashboard/admin/delivery/transport');
		expect(localized(g.detail)).toContain('sendgrid.net');
		// The summary leads with the unfinished alignment step.
		expect(localized(r.summary)).toContain('sendgrid.net');
	});

	it('names the misaligned domains when no explicit reason is supplied', () => {
		const g = gate(
			deriveDeliveryReadiness(
				input({ transportMisaligned: true, misalignedDomains: ['acme.com', 'widgets.io'] })
			),
			'alignment'
		);
		expect(localized(g.detail)).toContain('acme.com, widgets.io');
	});

	it('stays blocked (not merely incomplete) when the transport is also missing', () => {
		const r = deriveDeliveryReadiness(
			input({ transportConfigured: false, transportMisaligned: true })
		);
		expect(r.level).toBe('blocked');
	});
});

describe('readinessInputFromSources — outbound alignment', () => {
	const verifiedRow: ReadinessDomainRow = { status: 'verified', missing: [] };
	const relayFacts = (over: Partial<OutboundTransportFacts> = {}): OutboundTransportFacts => ({
		kind: 'smtp',
		returnPathDomain: null,
		dkimDomain: null,
		...over,
	});

	it('warns for a relay that signs and bounces as its own foreign domain', () => {
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow], null, {
			facts: relayFacts({ dkimDomain: 'sendgrid.net', returnPathDomain: 'sendgrid.net' }),
			fromDomains: ['acme.com'],
		});
		expect(result.transportMisaligned).toBe(true);
		expect(result.misalignedDomains).toEqual(['acme.com']);
		expect(result.alignmentReason).toContain('sendgrid.net');
	});

	it('passes for the built-in MTA (signs per From-domain)', () => {
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow], null, {
			facts: { kind: 'mta', returnPathDomain: 'bounces.owlat.com', dkimDomain: null },
			fromDomains: ['acme.com'],
		});
		expect(result.transportMisaligned).toBe(false);
		expect(result.misalignedDomains).toEqual([]);
	});

	it('passes for a relay configured to sign as the sending domain', () => {
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow], null, {
			facts: relayFacts({ dkimDomain: 'acme.com', returnPathDomain: 'bounce.acme.com' }),
			fromDomains: ['mail.acme.com'],
		});
		expect(result.transportMisaligned).toBe(false);
	});

	it('passes for SES with a domain (Easy DKIM) identity signing as the sending domain', () => {
		// SES isn't the built-in MTA, so it has no per-From-domain default: it aligns
		// only when the operator has declared its DKIM `d=` as their sending domain.
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow], null, {
			facts: { kind: 'ses', returnPathDomain: null, dkimDomain: 'acme.com' },
			fromDomains: ['acme.com'],
		});
		expect(result.transportMisaligned).toBe(false);
	});

	it('leaves SES with undeclared identities as unknown (no warning, never a claimed failure)', () => {
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow], null, {
			facts: { kind: 'ses', returnPathDomain: null, dkimDomain: null },
			fromDomains: ['acme.com'],
		});
		expect(result.transportMisaligned).toBe(false);
		expect(result.misalignedDomains).toEqual([]);
		expect(result.alignmentReason).toBeNull();
	});

	it('warns for SES configured to sign and bounce as a foreign domain', () => {
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow], null, {
			facts: { kind: 'ses', returnPathDomain: 'amazonses.com', dkimDomain: 'amazonses.com' },
			fromDomains: ['acme.com'],
		});
		expect(result.transportMisaligned).toBe(true);
		expect(result.misalignedDomains).toEqual(['acme.com']);
		expect(result.alignmentReason).toContain('amazonses.com');
	});

	it('leaves alignment unset (no warning) when no alignment source is provided', () => {
		const result = readinessInputFromSources({ canSend: true }, [verifiedRow]);
		expect(result.transportMisaligned).toBe(false);
		expect(result.misalignedDomains).toEqual([]);
		expect(result.alignmentReason).toBeNull();
	});
});

describe('readinessInputFromSources — folding the two live sources', () => {
	function row(overrides: Partial<ReadinessDomainRow> = {}): ReadinessDomainRow {
		return { status: 'verified', missing: [], ...overrides };
	}

	it('reports auth against the most-active VERIFIED domain, not a more-active unverified one', () => {
		// Rows arrive most-active first: an unverified domain leads, a verified one
		// follows. Auth must be read from the verified one (what mail sends from).
		const rows: ReadinessDomainRow[] = [
			row({ status: 'pending', missing: ['SPF', 'DKIM', 'DMARC'] }),
			row({ status: 'verified', missing: ['DMARC'] }),
		];
		const result = readinessInputFromSources({ canSend: true }, rows);
		expect(result.domainVerified).toBe(true);
		expect(result.authMissing).toEqual(['DMARC']);
		expect(result.authComplete).toBe(false);
	});

	it('falls back to the most-active configured domain before any has verified', () => {
		const rows: ReadinessDomainRow[] = [
			row({ status: 'pending', missing: ['DKIM'] }),
			row({ status: 'failed', missing: ['SPF', 'DKIM', 'DMARC'] }),
		];
		const result = readinessInputFromSources({ canSend: false }, rows);
		expect(result.hasDomains).toBe(true);
		expect(result.domainVerified).toBe(false);
		// missing passthrough from the leading (most-active) row.
		expect(result.authMissing).toEqual(['DKIM']);
		expect(result.authComplete).toBe(false);
	});

	it('is fully unset with empty rows (no domain to authenticate)', () => {
		const result = readinessInputFromSources({ canSend: false }, []);
		expect(result).toEqual({
			transportConfigured: false,
			hasDomains: false,
			domainVerified: false,
			authComplete: false,
			authMissing: [],
			mtaStsEnforceWithoutRecord: false,
			transportMisaligned: false,
			misalignedDomains: [],
			alignmentReason: null,
		});
	});

	it('marks auth complete when the verified domain has no missing records', () => {
		const result = readinessInputFromSources({ canSend: true }, [row()]);
		expect(result.authComplete).toBe(true);
		expect(result.authMissing).toEqual([]);
	});

	it('carries transport canSend straight through', () => {
		expect(readinessInputFromSources({ canSend: true }, []).transportConfigured).toBe(true);
		expect(readinessInputFromSources({ canSend: false }, [row()]).transportConfigured).toBe(false);
	});

	it('warns only when MTA-STS enforce is published WITHOUT the record verified', () => {
		const enforceUnverified = readinessInputFromSources({ canSend: true }, [row()], {
			mode: 'enforce',
			recordVerified: false,
		});
		expect(enforceUnverified.mtaStsEnforceWithoutRecord).toBe(true);

		const enforceVerified = readinessInputFromSources({ canSend: true }, [row()], {
			mode: 'enforce',
			recordVerified: true,
		});
		expect(enforceVerified.mtaStsEnforceWithoutRecord).toBe(false);
	});

	it('never warns for testing/none modes or a missing (non-admin) source', () => {
		expect(
			readinessInputFromSources({ canSend: true }, [row()], {
				mode: 'testing',
				recordVerified: false,
			}).mtaStsEnforceWithoutRecord
		).toBe(false);
		expect(
			readinessInputFromSources({ canSend: true }, [row()], {
				mode: 'none',
				recordVerified: false,
			}).mtaStsEnforceWithoutRecord
		).toBe(false);
		expect(
			readinessInputFromSources({ canSend: true }, [row()], null).mtaStsEnforceWithoutRecord
		).toBe(false);
	});
});

/**
 * The dual-transport alignment gate (P3-5).
 *
 * Absence blocking nothing is the invariant under test: a deployment with no reference transport must
 * see NO gate at all — not a pending one, not an informational one. And when the
 * gate does appear, it must never change the send-path verdict: what it holds is
 * the ramp, not sending.
 */
function verifiedRow(): ReadinessDomainRow {
	return { status: 'verified', missing: [] };
}

function dualArmRow(overrides: Partial<ReadinessDualArmRow> = {}): ReadinessDualArmRow {
	return {
		domain: 'acme.com',
		verdict: 'aligned',
		checks: [
			{ id: 'from_domain', status: 'pass', detail: 'Both arms send from acme.com.', remedy: '' },
			{ id: 'spf', status: 'pass', detail: 'One SPF record authorizes both arms.', remedy: '' },
			{ id: 'dkim', status: 'pass', detail: 'distinct selectors', remedy: '' },
			{ id: 'dmarc', status: 'pass', detail: 'aligned', remedy: '' },
		],
		isMeasurementDegraded: false,
		measurementDegradedReason: null,
		...overrides,
	};
}

const BLOCKED_ROW = dualArmRow({
	verdict: 'blocked',
	checks: [
		{ id: 'from_domain', status: 'pass', detail: 'Both arms send from acme.com.', remedy: '' },
		{
			id: 'spf',
			status: 'fail',
			detail: 'The merged SPF record needs 11 DNS lookups; RFC 7208 allows 10.',
			remedy: 'Flatten include:j.example to ip4/ip6 mechanisms.',
		},
		{ id: 'dkim', status: 'pass', detail: 'distinct selectors', remedy: '' },
		{ id: 'dmarc', status: 'pass', detail: 'aligned', remedy: '' },
	],
});

describe('summarizeDualArmAlignment', () => {
	// "Nothing to say" is the ABSENCE of a summary, encoded once. There is no
	// `not_applicable` state for a caller to forget to filter out.
	it('says nothing at all with no rows, null rows, or only single_arm rows', () => {
		for (const rows of [null, undefined, [], [dualArmRow({ verdict: 'single_arm' })]]) {
			expect(summarizeDualArmAlignment(rows)).toBeUndefined();
		}
	});

	it('ranks blocked above unknown above aligned', () => {
		expect(
			summarizeDualArmAlignment([dualArmRow({ verdict: 'unknown' }), BLOCKED_ROW])?.state
		).toBe('blocked');
		expect(
			summarizeDualArmAlignment([dualArmRow(), dualArmRow({ verdict: 'unknown' })])?.state
		).toBe('unknown');
		expect(summarizeDualArmAlignment([dualArmRow()])?.state).toBe('aligned');
	});

	it('carries the first failing remedy and the degraded reason', () => {
		const summary = summarizeDualArmAlignment([
			{ ...BLOCKED_ROW, isMeasurementDegraded: true, measurementDegradedReason: 'coarser bounces' },
		]);
		expect(summary?.remedy).toContain('Flatten include:j.example');
		expect(summary?.degradedReason).toBe('coarser bounces');
		expect(summary?.domains).toEqual(['acme.com']);
	});
});

describe('the dual-transport alignment gate', () => {
	it('is absent entirely for a deployment with no reference transport', () => {
		const standalone = deriveDeliveryReadiness(
			readinessInputFromSources({ canSend: true }, [verifiedRow()], null, null, [
				dualArmRow({ verdict: 'single_arm' }),
			])
		);
		expect(standalone.gates.some((g) => g.key === 'dual-arm-alignment')).toBe(false);
		expect(standalone.level).toBe('ready');
		expect(localized(standalone.summary)).toContain('Everything checks out');
	});

	it('renders a ready gate when both arms align, without changing the verdict', () => {
		const readiness = deriveDeliveryReadiness(
			input({
				dualArmAlignment: {
					state: 'aligned',
					domains: ['acme.com'],
					remedy: null,
					degradedReason: null,
				},
			})
		);
		const dualArm = gate(readiness, 'dual-arm-alignment');
		expect(dualArm.status).toBe('ready');
		expect(localized(dualArm.detail)).toContain('look identical to mailboxes');
		expect(readiness.level).toBe('ready');
	});

	it('renders an attention gate carrying the remedy, but never blocks sending', () => {
		const readiness = deriveDeliveryReadiness(
			readinessInputFromSources({ canSend: true }, [verifiedRow()], null, null, [BLOCKED_ROW])
		);
		const dualArm = gate(readiness, 'dual-arm-alignment');
		expect(dualArm.status).toBe('attention');
		expect(localized(dualArm.detail)).toContain('Flatten include:j.example');
		expect(localized(dualArm.actionLabel)).toBe('Review records');
		// The ramp is held; the instance is still ready to send.
		expect(readiness.canSend).toBe(true);
		expect(readiness.level).toBe('ready');
	});

	it('renders unresolved DNS as pending with nothing for the operator to do', () => {
		const readiness = deriveDeliveryReadiness(
			readinessInputFromSources({ canSend: true }, [verifiedRow()], null, null, [
				dualArmRow({ verdict: 'unknown' }),
			])
		);
		const dualArm = gate(readiness, 'dual-arm-alignment');
		expect(dualArm.status).toBe('pending');
		expect(dualArm.actionHref).toBeNull();
		expect(localized(dualArm.detail)).toContain('nothing for you to do');
	});

	it('appends the degraded-measurement line to an otherwise aligned gate', () => {
		const readiness = deriveDeliveryReadiness(
			readinessInputFromSources({ canSend: true }, [verifiedRow()], null, null, [
				dualArmRow({
					isMeasurementDegraded: true,
					measurementDegradedReason: 'Measurement confidence is lowered; the ramp is not blocked.',
				}),
			])
		);
		expect(localized(gate(readiness, 'dual-arm-alignment').detail)).toContain(
			'Measurement confidence is lowered'
		);
	});
});

describe('deriveDeliveryReadiness — stream verdicts', () => {
	const viaProvider: StreamTransportFacts = {
		canSend: true,
		providerLabels: ['Amazon SES'],
		usesOwnMta: false,
	};
	const viaOwnMta: StreamTransportFacts = {
		canSend: true,
		providerLabels: ['Owlat MTA'],
		usesOwnMta: true,
	};
	const verifiedSender = { address: 'hello@acme.com', isDomainVerified: true };

	/** A ready instance whose two streams are described by the given transport facts. */
	function streamInput(
		transport: StreamTransportFacts,
		overrides: Partial<ReadinessInput> = {}
	): ReadinessInput {
		return input({
			streamTransport: { transactional: transport, marketing: transport },
			transactionalSender: verifiedSender,
			...overrides,
		});
	}

	function verdict(readiness: ReturnType<typeof deriveDeliveryReadiness>, stream: MailStream) {
		const found = readiness.streams.find((v) => v.stream === stream);
		if (!found) throw new Error(`missing verdict ${stream}`);
		return found;
	}

	it('blocks transactional mail when no sender is set, although transport and a verified domain exist', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaProvider, { transactionalSender: { address: null, isDomainVerified: false } })
		);
		const transactional = verdict(r, 'transactional');
		expect(transactional.level).toBe('blocked');
		expect(localized(transactional.label)).toBe('Blocked');
		expect(localized(transactional.sentence)).toContain('No sender is set');
		// The sender is set where transactional mail is managed.
		expect(transactional.actionHref).toBe('/dashboard/send/transactional?sender=edit');
		// Campaigns use their own senders, so the marketing stream is unaffected.
		expect(verdict(r, 'marketing').level).toBe('ready');
		expect(r.level).toBe('blocked');
	});

	it('blocks transactional mail when the default sender is on an unverified domain', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaProvider, {
				transactionalSender: { address: 'noreply@example.com', isDomainVerified: false },
			})
		);
		expect(verdict(r, 'transactional').level).toBe('blocked');
		expect(localized(verdict(r, 'transactional').sentence)).toContain('noreply@example.com');
	});

	it('follows the resolved transactional sender, not the default one', () => {
		const ownUnverified = deriveDeliveryReadiness(
			streamInput(viaProvider, {
				transactionalSender: {
					address: 'account@mail.acme.com',
					isDomainVerified: false,
					source: 'transactional',
				},
			})
		);
		expect(verdict(ownUnverified, 'transactional').level).toBe('blocked');
		expect(localized(verdict(ownUnverified, 'transactional').sentence)).toContain(
			'account@mail.acme.com'
		);

		const own = deriveDeliveryReadiness(
			streamInput(viaProvider, {
				transactionalSender: {
					address: 'account@mail.acme.com',
					isDomainVerified: true,
					source: 'transactional',
				},
			})
		);
		const gate = own.gates.find((g) => g.key === 'transactional-sender');
		expect(localized(gate!.title)).toBe('Transactional sender');
		expect(localized(gate!.detail)).toBe(
			'Transactional mail goes out from account@mail.acme.com, its own sender.'
		);

		const fallback = deriveDeliveryReadiness(
			streamInput(viaProvider, {
				transactionalSender: { ...verifiedSender, source: 'default' },
			})
		);
		expect(localized(fallback.gates.find((g) => g.key === 'transactional-sender')!.detail)).toBe(
			'Transactional mail goes out from the default sender, hello@acme.com.'
		);
	});

	it('asks for attention on marketing when the warm-up is halted, and leaves transactional ready', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaOwnMta, {
				mailServer: 'healthy',
				warmupHalted: true,
				marketingCapacity: { paced: true, today: 400 },
			})
		);
		const marketing = verdict(r, 'marketing');
		expect(marketing.level).toBe('attention');
		expect(localized(marketing.label)).toBe('Needs attention');
		expect(localized(marketing.sentence)).toContain('Warm-up is halted');
		expect(verdict(r, 'transactional').level).toBe('ready');
	});

	it('reads a capped warm-up day as paced, not as a problem', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaOwnMta, {
				mailServer: 'healthy',
				marketingCapacity: { paced: true, today: 1200 },
			})
		);
		const marketing = verdict(r, 'marketing');
		expect(marketing.level).toBe('ready');
		expect(localized(marketing.sentence)).toContain('Paced by warm-up');
		const capacity = gate(r, 'capacity');
		expect(capacity.status).toBe('ready');
		expect(capacity.tone).toBe('neutral');
	});

	it('asks for attention when today has no campaign capacity left', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaOwnMta, {
				mailServer: 'healthy',
				marketingCapacity: { paced: true, today: 0 },
			})
		);
		expect(verdict(r, 'marketing').level).toBe('attention');
	});

	it('shows no mail-server, sending-IP or warm-up gate on an instance that sends only through a provider', () => {
		const result = readinessInputFromSources(
			{ canSend: true },
			[{ status: 'verified', missing: [] }],
			null,
			null,
			null,
			{
				streams: { transactional: viaProvider, campaign: viaProvider },
				mailServer: null,
				transactionalSender: verifiedSender,
				warming: {
					phase: 'plateau',
					ips: [{ ip: '192.0.2.1', pool: 'campaign', active: true, blockReasons: ['dnsbl'] }],
				},
				sendingReadiness: { capped: true, today: 0 },
			}
		);
		const r = deriveDeliveryReadiness(result);
		const keys = r.gates.map((g) => g.key);
		expect(keys).not.toContain('mail-server');
		expect(keys).not.toContain('sending-ips');
		expect(keys).not.toContain('capacity');
		expect(r.streams.map((v) => v.level)).toEqual(['ready', 'ready']);
		expect(localized(verdict(r, 'transactional').sentence)).toContain('via Amazon SES');
	});

	it('blocks both streams when the own mail server is unreachable', () => {
		const r = deriveDeliveryReadiness(streamInput(viaOwnMta, { mailServer: 'unreachable' }));
		expect(verdict(r, 'transactional').level).toBe('blocked');
		expect(verdict(r, 'marketing').level).toBe('blocked');
		const g = gate(r, 'mail-server');
		expect(g.transport).toBe('shared.deliveryReadiness.transport.ownServer');
		expect(localized(verdict(r, 'transactional').sentence)).toContain(
			"can't reach the mail server"
		);
	});

	it('blocks both streams and points at the domains when mail is held for a DKIM key', () => {
		const r = deriveDeliveryReadiness(streamInput(viaOwnMta, { mailServer: 'signing_held' }));
		expect(verdict(r, 'transactional').level).toBe('blocked');
		expect(verdict(r, 'marketing').level).toBe('blocked');
		const g = gate(r, 'mail-server');
		expect(g.actionHref).toBe('/dashboard/admin/delivery/domains');
		expect(localized(g.detail)).toContain('no usable DKIM key');
	});

	it('blocks only the stream whose every sending IP is held', () => {
		const result = readinessInputFromSources(
			{ canSend: true },
			[{ status: 'verified', missing: [] }],
			null,
			null,
			null,
			{
				streams: { transactional: viaOwnMta, campaign: viaOwnMta },
				mailServer: 'healthy',
				transactionalSender: verifiedSender,
				warming: {
					phase: 'ramp',
					ips: [
						{ ip: '192.0.2.1', pool: 'campaign', active: true, blockReasons: ['fcrdns'] },
						{ ip: '192.0.2.2', pool: 'transactional', active: true },
					],
				},
			}
		);
		const r = deriveDeliveryReadiness(result);
		expect(verdict(r, 'marketing').level).toBe('blocked');
		expect(verdict(r, 'transactional').level).toBe('ready');
	});

	it('says why Microsoft mail from an address is held, without blocking the stream', () => {
		const result = readinessInputFromSources(
			{ canSend: true },
			[{ status: 'verified', missing: [] }],
			null,
			null,
			null,
			{
				streams: { transactional: viaOwnMta, campaign: viaOwnMta },
				mailServer: 'healthy',
				transactionalSender: verifiedSender,
				warming: {
					phase: 'ramp',
					ips: [
						{ ip: '192.0.2.1', pool: 'campaign', active: true },
						{ ip: '192.0.2.2', pool: 'transactional', active: true },
					],
					microsoftHeldIps: ['192.0.2.1'],
				},
			}
		);
		const r = deriveDeliveryReadiness(result);
		const held = r.gates.filter((g) => g.key === 'microsoft-hold');
		expect(held).toHaveLength(1);
		expect(held[0]!.streams).toEqual(['marketing']);
		expect(held[0]!.isBlocking).toBe(false);
		expect(localized(held[0]!.detail)).toContain('192.0.2.1');
		expect(localized(held[0]!.detail)).toContain('Microsoft');
		expect(verdict(r, 'marketing').level).toBe('attention');
		expect(verdict(r, 'transactional').level).toBe('ready');
	});

	it('asks for DMARC on the marketing stream only', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaProvider, { authComplete: false, authMissing: ['DMARC'] })
		);
		expect(verdict(r, 'transactional').level).toBe('ready');
		expect(verdict(r, 'marketing').level).toBe('attention');
		expect(gate(r, 'dmarc').streams).toEqual(['marketing']);
	});

	it('flags complaints over the limit on marketing, and an unknown unsubscribe check adds no gate', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaProvider, { complaintRate: 0.004, oneClickUnsubscribe: null })
		);
		expect(verdict(r, 'marketing').level).toBe('attention');
		expect(r.gates.find((g) => g.key === 'unsubscribe')).toBeUndefined();
		expect(gate(r, 'complaints').actionHref).toBe(
			'/dashboard/audience/suppressions?reason=complained'
		);
		expect(localized(gate(r, 'complaints').actionLabel!)).toBe('Review complaints');
	});

	it('says a bounce rate over the limit asks for attention and links to the bounced addresses', () => {
		const r = deriveDeliveryReadiness(streamInput(viaProvider, { bounceRate: 0.031 }));
		const g = gate(r, 'bounces');
		expect(g.status).toBe('attention');
		expect(g.streams).toEqual(['marketing']);
		expect(g.actionHref).toBe('/dashboard/audience/suppressions?reason=bounced');
		expect(localized(g.actionLabel!)).toBe('Review bounced addresses');
		expect(localized(g.detail)).toBe(
			'3.10% of your mail bounced, over the 2% limit. Remove addresses that bounce before the next campaign.'
		);
		expect(verdict(r, 'marketing').level).toBe('attention');
		expect(verdict(r, 'transactional').level).toBe('ready');
	});

	it('passes the bounce gate under the limit, read off the reputation the page loads', () => {
		const sources = readinessInputFromSources(
			{ canSend: true },
			[{ status: 'verified', missing: [] }],
			null,
			null,
			null,
			{
				streams: { transactional: viaProvider, campaign: viaProvider },
				mailServer: null,
				transactionalSender: verifiedSender,
				reputation: { bounceRate: 0.004, complaintRate: 0 },
			}
		);
		const g = gate(deriveDeliveryReadiness(sources), 'bounces');
		expect(g.status).toBe('ready');
		expect(g.actionHref).toBeNull();
		expect(localized(g.detail)).toBe('0.40% of your mail bounced, under the 2% limit.');
	});

	it('gives each stream its own transport gate when only one of them can send', () => {
		const r = deriveDeliveryReadiness(
			input({
				streamTransport: {
					transactional: { canSend: false, providerLabels: [], usesOwnMta: false },
					marketing: viaProvider,
				},
				transactionalSender: verifiedSender,
			})
		);
		const transports = r.gates.filter((g) => g.key === 'transport');
		expect(transports.map((g) => g.streams)).toEqual([['transactional'], ['marketing']]);
		expect(verdict(r, 'transactional').level).toBe('blocked');
		expect(localized(verdict(r, 'transactional').sentence)).toContain('for transactional mail');
		expect(verdict(r, 'marketing').level).toBe('ready');
	});

	it('blocks campaigns and warns transactional mail when bounce reports cannot come back', () => {
		const noFeedback = { ...viaProvider, feedbackMissing: ['MTA_WEBHOOK_SECRET'] };
		const r = deriveDeliveryReadiness(
			input({
				streamTransport: { transactional: noFeedback, marketing: noFeedback },
				transactionalSender: verifiedSender,
			})
		);
		const transports = r.gates.filter((g) => g.key === 'transport');
		expect(transports.map((g) => g.streams)).toEqual([['transactional'], ['marketing']]);
		expect(transports.map((g) => g.actionHref)).toEqual([
			'/dashboard/admin/delivery/transport',
			'/dashboard/admin/delivery/transport',
		]);
		expect(localized(transports[1]!.detail)).toContain('MTA_WEBHOOK_SECRET is not set');
		expect(verdict(r, 'marketing').level).toBe('blocked');
		expect(verdict(r, 'transactional').level).toBe('attention');
	});

	it('gives no verdict to a stream whose feature is switched off', () => {
		const r = deriveDeliveryReadiness(
			streamInput(viaProvider, {
				streamsEnabled: { transactional: false },
				transactionalSender: { address: null, isDomainVerified: false },
			})
		);
		expect(r.streams.map((v) => v.stream)).toEqual(['marketing']);
		expect(r.gates.find((g) => g.key === 'transactional-sender')).toBeUndefined();
		expect(r.level).toBe('ready');
	});
});

describe('deriveDeliveryReadiness — a suspended instance', () => {
	const viaProvider: StreamTransportFacts = {
		canSend: true,
		providerLabels: ['Amazon SES'],
		usesOwnMta: false,
	};
	const ready = input({
		streamTransport: { transactional: viaProvider, marketing: viaProvider },
		transactionalSender: { address: 'hello@acme.com', isDomainVerified: true },
	});

	it.each([
		['suspended', 'Sending is suspended on this instance'],
		['banned', 'Sending is disabled on this instance'],
	] as const)('blocks both streams while %s, however ready the rest is', (status, sentence) => {
		const r = deriveDeliveryReadiness({ ...ready, sendingSuspension: status });
		expect(r.level).toBe('blocked');
		expect(localized(r.headline)).not.toBe('Ready to send');
		for (const stream of r.streams) {
			expect(stream.level).toBe('blocked');
			expect(localized(stream.sentence)).toContain(sentence);
			expect(stream.actionHref).toBe('/dashboard/admin/delivery#sending-status');
		}
		expect(localized(gate(r, 'sending-suspended').actionLabel ?? '')).toBe(
			'See why and how it resumes'
		);
	});

	it('blocks marketing alone while only marketing is suspended', () => {
		const r = deriveDeliveryReadiness({
			...ready,
			sendingSuspension: 'suspended',
			sendingStopScope: 'marketing',
		});
		const levels = Object.fromEntries(r.streams.map((stream) => [stream.stream, stream.level]));
		expect(levels).toEqual({ transactional: 'ready', marketing: 'blocked' });
		expect(r.level).toBe('blocked');
		expect(localized(gate(r, 'sending-suspended').detail)).toContain(
			'Marketing sending is suspended on this instance'
		);
	});

	it('adds no gate while sending is allowed', () => {
		const r = deriveDeliveryReadiness(ready);
		expect(r.level).toBe('ready');
		expect(r.gates.some((g) => g.key === 'sending-suspended')).toBe(false);
	});

	it('reads the status from the sending overview', () => {
		const folded = readinessInputFromSources({ canSend: true }, [verifiedRow()], null, null, null, {
			streams: { transactional: viaProvider, campaign: viaProvider },
			mailServer: null,
			transactionalSender: null,
			abuseStatus: 'suspended',
			sendingStopScope: 'marketing',
		});
		expect(folded.sendingSuspension).toBe('suspended');
		expect(folded.sendingStopScope).toBe('marketing');
	});
});
