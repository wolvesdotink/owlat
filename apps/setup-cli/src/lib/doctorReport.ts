/**
 * The typed report behind `owlat-setup doctor`.
 *
 * Every check doctor runs is recorded here once, as a {@link DoctorCheck} with a
 * stable id, and both outputs are rendered FROM that record: the human checklist
 * (streamed line by line, so a slow MTA probe still shows progress) and the
 * `--json` document. Neither output builds its own list, so a check cannot
 * appear in one and not the other, or pass in one and fail in the other.
 *
 * What a message may contain is decided by `doctorText.ts`: messages are built
 * from code-owned and untrusted parts, configured values only go through its
 * sanitizers, and the known-secret pass runs over the untrusted parts once, at
 * record time, before either renderer sees them. Ids, subjects and the other
 * structured fields are identifiers and never pass through it.
 *
 * The JSON shape is a contract for scripts (deployment verification, support
 * bundles). Ids, components and remediation codes are stable; renaming one is a
 * breaking change and needs a `schemaVersion` bump. Adding a check, an id or a
 * field is additive.
 */

import pc from 'picocolors';
import type { EnvMap } from './env';
import { createDoctorRedactor, type DoctorRedactor, type DoctorText } from './doctorText';

/** Bumped only for a breaking change to the JSON shape or to an existing id. */
export const DOCTOR_REPORT_SCHEMA_VERSION = 1;

/** Every check id doctor can emit, in the order the checks run. */
export const DOCTOR_CHECK_IDS = [
	'env.file',
	'flags.state',
	'env.required',
	'env.site_url',
	'send_path.provider',
	'send_path.credential',
	'mta.health',
	'mta.queue_store',
	'mta.worker',
	'mta.dns',
	'mta.circuit_breaker',
	'mta.identity',
	'mta.queue_leak',
	'mta.sending_ips',
	'mta.tcp25',
	'mta.ip_audit',
	'mta.system_sender_dns',
	'compose.override',
	'compose.services',
	'compose.cli',
	'containers.health',
	'version.drift',
	'mta.egress_address',
	'env.acme',
	'compose.docker',
	'version.source',
	'version.record',
	'mta.queue_full',
	'mta.bulk_queue_full',
	'host.disk_space',
	'version.scripts',
] as const;

export type DoctorCheckId = (typeof DOCTOR_CHECK_IDS)[number];

/** The part of the install a check observes. */
export type DoctorComponent =
	| 'config'
	| 'send_path'
	| 'mta'
	| 'compose'
	| 'containers'
	| 'version'
	| 'host';

/**
 * What a failure of the check means: an `error` fails the run and its exit
 * code, a `warning` is reported and leaves both alone.
 */
export type DoctorSeverity = 'error' | 'warning';

/** A stable, machine-readable pointer to the fix for a failed check. */
export type DoctorRemediation =
	| 'run_setup'
	| 'set_env_var'
	| 'set_public_url'
	| 'configure_email_provider'
	| 'check_mta'
	| 'check_ip_reputation'
	| 'fix_reverse_dns'
	| 'report_queue_leak'
	| 'drain_mail_queue'
	| 'configure_sending_ips'
	| 'unblock_outbound_smtp'
	| 'replace_or_delist_ip'
	| 'publish_dns_records'
	| 'start_stack'
	| 'install_docker_compose'
	| 'connect_docker'
	| 'inspect_container'
	| 'recreate_containers'
	| 'update_checkout'
	| 'fix_version_record'
	| 'renew_scripts'
	| 'free_disk_space';

const CHECK_META: Record<
	DoctorCheckId,
	{ component: DoctorComponent; remediation: DoctorRemediation; severity?: DoctorSeverity }
> = {
	'env.file': { component: 'config', remediation: 'run_setup' },
	'flags.state': { component: 'config', remediation: 'run_setup' },
	'env.required': { component: 'config', remediation: 'set_env_var' },
	'env.site_url': { component: 'config', remediation: 'set_public_url' },
	'env.acme': { component: 'config', remediation: 'set_env_var' },
	'send_path.provider': { component: 'send_path', remediation: 'configure_email_provider' },
	'send_path.credential': { component: 'send_path', remediation: 'set_env_var' },
	'mta.health': { component: 'mta', remediation: 'check_mta' },
	'mta.queue_store': { component: 'mta', remediation: 'check_mta' },
	'mta.worker': { component: 'mta', remediation: 'check_mta' },
	'mta.dns': { component: 'mta', remediation: 'check_mta' },
	'mta.circuit_breaker': { component: 'mta', remediation: 'check_ip_reputation' },
	'mta.identity': { component: 'mta', remediation: 'fix_reverse_dns' },
	'mta.egress_address': { component: 'mta', remediation: 'configure_sending_ips' },
	'mta.queue_leak': { component: 'mta', remediation: 'report_queue_leak' },
	'mta.queue_full': { component: 'mta', remediation: 'drain_mail_queue' },
	// A large campaign fills its own share in normal operation.
	'mta.bulk_queue_full': {
		component: 'mta',
		remediation: 'drain_mail_queue',
		severity: 'warning',
	},
	'mta.sending_ips': { component: 'mta', remediation: 'configure_sending_ips' },
	'mta.tcp25': { component: 'mta', remediation: 'unblock_outbound_smtp' },
	'mta.ip_audit': { component: 'mta', remediation: 'replace_or_delist_ip' },
	'mta.system_sender_dns': { component: 'mta', remediation: 'publish_dns_records' },
	'compose.override': { component: 'compose', remediation: 'run_setup' },
	'compose.services': { component: 'compose', remediation: 'start_stack' },
	'compose.cli': { component: 'compose', remediation: 'install_docker_compose' },
	'compose.docker': { component: 'compose', remediation: 'connect_docker' },
	'containers.health': { component: 'containers', remediation: 'inspect_container' },
	'version.drift': { component: 'version', remediation: 'recreate_containers' },
	// The stack runs fine on a checkout older than its release; only whoever
	// reads the source is misled.
	'version.source': { component: 'version', remediation: 'update_checkout', severity: 'warning' },
	'version.record': {
		component: 'version',
		remediation: 'fix_version_record',
		severity: 'warning',
	},
	'version.scripts': { component: 'version', remediation: 'renew_scripts', severity: 'warning' },
	// The running stack may be fine with less; the next update is refused.
	'host.disk_space': { component: 'host', remediation: 'free_disk_space', severity: 'warning' },
};

/** The checklist prefix each component has always printed with. */
const TEXT_PREFIX: Record<DoctorComponent, string> = {
	config: '',
	send_path: 'SEND PATH: ',
	mta: 'SEND PATH: ',
	compose: '',
	containers: 'CONTAINERS: ',
	version: 'VERSION: ',
	host: '',
};

/** One evaluated check, before it is recorded. Evaluators return these. */
export interface DoctorFinding {
	check: DoctorCheckId;
	ok: boolean;
	message: DoctorText;
	/**
	 * What the check is about when it runs once per item: an env key name, an IP,
	 * a compose service. An identifier, printed as is.
	 */
	subject?: string;
}

export interface DoctorCheck {
	id: DoctorCheckId;
	subject?: string;
	component: DoctorComponent;
	status: 'pass' | 'fail';
	severity: DoctorSeverity;
	/** Sanitized and redacted, uncoloured, without the text-mode component prefix. */
	message: string;
	/** Present on failed checks only. */
	remediation?: DoctorRemediation;
}

export interface DoctorReport {
	schemaVersion: typeof DOCTOR_REPORT_SCHEMA_VERSION;
	command: 'doctor';
	generatedAt: string;
	ok: boolean;
	/** `failed` counts failed errors, `warnings` failed warnings; only `failed` makes `ok` false. */
	summary: { total: number; passed: number; failed: number; warnings: number };
	activeFeatures: string[];
	checks: DoctorCheck[];
}

/** Collects checks in run order and notifies a listener as each one lands. */
export class DoctorReportBuilder {
	readonly checks: DoctorCheck[] = [];
	private redact: DoctorRedactor = (message) => String(message);
	private codeOwnedOnly = false;

	constructor(private readonly onCheck?: (check: DoctorCheck) => void) {}

	/** Redact every later message against this env (call once `.env` is read). */
	useEnv(env: EnvMap): void {
		this.redact = createDoctorRedactor(env);
	}

	/**
	 * Record only the code-owned text of every later message, with each run of
	 * runtime text (MTA answers, docker status lines, error messages) withheld.
	 */
	withholdRuntimeText(): void {
		this.codeOwnedOnly = true;
	}

	record(finding: DoctorFinding): void {
		const meta = CHECK_META[finding.check];
		const check: DoctorCheck = {
			id: finding.check,
			...(finding.subject !== undefined ? { subject: finding.subject } : {}),
			component: meta.component,
			status: finding.ok ? 'pass' : 'fail',
			severity: meta.severity ?? 'error',
			message: this.codeOwnedOnly ? finding.message.codeOwned() : this.redact(finding.message),
			...(finding.ok ? {} : { remediation: meta.remediation }),
		};
		this.checks.push(check);
		this.onCheck?.(check);
	}

	build(activeFeatures: string[], generatedAt: Date): DoctorReport {
		const failing = this.checks.filter((check) => check.status === 'fail');
		const failed = failing.filter((check) => check.severity === 'error').length;
		const warnings = failing.length - failed;
		return {
			schemaVersion: DOCTOR_REPORT_SCHEMA_VERSION,
			command: 'doctor',
			generatedAt: generatedAt.toISOString(),
			ok: failed === 0,
			summary: {
				total: this.checks.length,
				passed: this.checks.length - failing.length,
				failed,
				warnings,
			},
			activeFeatures,
			checks: [...this.checks],
		};
	}
}

/** One checklist line, exactly as doctor has always printed it. */
export function renderDoctorCheckLine(check: DoctorCheck): string {
	const mark =
		check.status === 'pass'
			? pc.green('✓')
			: check.severity === 'warning'
				? pc.yellow('!')
				: pc.red('✗');
	return `${mark} ${TEXT_PREFIX[check.component]}${check.message}`;
}

/** The closing line of the checklist. */
export function renderDoctorSummary(report: DoctorReport): string {
	const warned =
		report.summary.warnings > 0 ? ` with ${report.summary.warnings} warning(s) above` : '';
	return report.ok
		? pc.green(`All checks passed${warned}. Active features: ${report.activeFeatures.join(', ')}`)
		: pc.red(`${report.summary.failed} check(s) failed. Run \`owlat-setup config\` to fix.`);
}
