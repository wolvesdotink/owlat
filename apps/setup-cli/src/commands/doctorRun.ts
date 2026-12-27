/**
 * `owlat-setup doctor [--json]` — diagnose a broken install.
 *
 * Checks (in order):
 *   1. /opt/owlat/.env exists and parses.
 *   2. Required env vars for the active feature set are populated.
 *   2b. SITE_URL is public once the box sends mail as a public domain, so the
 *       links in verification, reset and invitation mail open off the box.
 *   3. SEND PATH: a sending feature is enabled AND a delivery provider
 *      (EMAIL_PROVIDER + its credentials) is actually configured — so doctor
 *      never green-lights an install that cannot send any mail.
 *   3b. SEND PATH: the pre-flight IP audit verdict for each sending address,
 *       with its next action and any delisting URL — advisory, and silent when
 *       no audit has been recorded.
 *   4. docker-compose.override.yml exists and matches the stored flags.
 *   4b. The disk has the free space the updater asks for before an update.
 *       A warning: the stack may run on less, but the next update is refused.
 *   5. Containers are running (best-effort: `docker compose ps` parse).
 *   5b. CONTAINERS: no container is crash-looping or failing its healthcheck —
 *       being LISTED by `docker compose ps` is not the same as being up.
 *   5c. VERSION: every Owlat container actually runs the configured
 *       OWLAT_VERSION. Compose pins images to `${OWLAT_VERSION:-dev}`, so
 *       advancing `.env` without recreating the containers leaves the version
 *       the product REPORTS diverged from the one it RUNS.
 *   5d. VERSION: the install directory's VERSION file names the release `.env`
 *       pins, and its git checkout is that release. Warnings only: the stack
 *       runs either way, and updates leave the checkout where it was.
 *   5e. VERSION: the `owlat` command and its scripts are the running release's.
 *       A warning: an update keeps a script that was changed on the server.
 *
 * Reports findings as a checklist, or with `--json` as one redacted
 * {@link DoctorReport} document on stdout; non-zero exit on any failure in
 * either mode. Both outputs render the same recorded checks.
 */

import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
	getRequiredEnvVars,
	needsDeliveryProvider,
	resolveFlags,
	type FeatureFlagState,
} from '@owlat/shared/featureFlags';
import { isOwnSendProviderKind } from '@owlat/shared/sendProviderCatalog';
import {
	evaluateContainerStates,
	evaluateVersionDrift,
	parseComposePs,
} from '@owlat/shared/containerHealth';
import { freeBytesAt, gib, MIN_FREE_BYTES_FOR_UPDATE } from '@owlat/shared/updateDiskSpace';
import { readEnv } from '../lib/env';
import { parseFlagState } from '../lib/flagState';
import {
	DoctorReportBuilder,
	renderDoctorCheckLine,
	renderDoctorSummary,
	type DoctorCheck,
	type DoctorReport,
} from '../lib/doctorReport';
import { doctorText, envValue, trusted } from '../lib/doctorText';
import { evaluateAcmeSidecar } from '../lib/acmeSidecar';
import { evaluateHostScripts } from '../lib/hostScripts';
import { evaluateSourceCheckout, evaluateVersionRecord } from '../lib/installCheckout';
import {
	evaluateSendPath,
	evaluateSiteUrl,
	probeIpAudit,
	probeMtaHealth,
	refreshMtaIdentity,
} from './doctor';
import {
	SYSTEM_SENDER_DNS_FUNCTION,
	parseSystemSenderDnsStatus,
	runConvexQuery,
	systemSenderDnsFindings,
} from '../lib/systemSenderDns';

interface DoctorOptions {
	owlatDir: string;
	positional: string[];
	args?: string[];
}

/** The runtime edges of a doctor run, injectable so the whole run is testable. */
export interface DoctorIo {
	/**
	 * `docker compose ps --format json` in `cwd`, with its exit code; throws when
	 * docker cannot be started. A non-zero exit is usually a daemon or socket
	 * doctor cannot reach, and its stdout is then empty, not a list of nothing.
	 */
	composePs(cwd: string): Promise<{ code: number; stdout: string; stderr: string }>;
	/** stdout of `convex run <fn>` through the deploy image in `cwd`; throws when it cannot run. */
	convexRun(cwd: string, fn: string): Promise<string>;
	/** Bytes free on the disk that holds `dir`, or null when it cannot be read. */
	freeBytes(dir: string): number | null;
	now(): Date;
	print(line: string): void;
}

const BUN_DOCTOR_IO: DoctorIo = {
	async composePs(cwd) {
		const proc = Bun.spawn(['docker', 'compose', 'ps', '--format', 'json'], {
			cwd,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stdout, stderr };
	},
	async convexRun(cwd, fn) {
		const output = await runConvexQuery(cwd, fn);
		if (output === null) throw new Error(`convex run ${fn} failed`);
		return output;
	},
	freeBytes: freeBytesAt,
	now: () => new Date(),
	print: (line) => console.log(line),
};

export interface CollectDoctorOptions {
	/**
	 * Ask the MTA to re-resolve reverse DNS before reading its health (default
	 * true). That is a write on the MTA's side, so a read-only collector such as
	 * the support bundle turns it off and reports the stored verdict.
	 */
	recheckIdentity?: boolean;
	/**
	 * Keep only the code-owned text of each message (default false). The support
	 * bundle sets it: runtime text such as an MTA headline or an IP-audit note
	 * can carry personal data that doctor's known-secret pass cannot recognise.
	 * Install paths are then named relative to the install directory, whose
	 * operator-chosen name can carry a person's or a client's name.
	 */
	codeOwnedMessages?: boolean;
}

/**
 * Run every check against the install in `owlatDir` and return the report.
 * `onCheck` sees each check as it is recorded, so the text checklist streams
 * while the slower MTA and docker probes are still running.
 */
export async function collectDoctorReport(
	owlatDir: string,
	io: DoctorIo,
	onCheck?: (check: DoctorCheck) => void,
	options: CollectDoctorOptions = {}
): Promise<DoctorReport> {
	const report = new DoctorReportBuilder(onCheck);
	if (options.codeOwnedMessages === true) report.withholdRuntimeText();
	// A file in the install directory, as a message may name it. The directory is
	// operator input even though doctor composes the path, so code-owned-only
	// output names the file by a fixed label instead.
	const shownInstallFile = (name: string) =>
		trusted(options.codeOwnedMessages === true ? `<install dir>/${name}` : join(owlatDir, name));

	const envPath = join(owlatDir, '.env');
	const envPresent = existsSync(envPath);
	const env = envPresent ? await readEnv(envPath) : {};
	report.useEnv(env);
	report.record({
		check: 'env.file',
		ok: envPresent,
		message: doctorText`.env file present at ${shownInstallFile('.env')}`,
	});

	// Read flags from the local mirror.
	const statePath = join(owlatDir, '.owlat-flags.json');
	let flags: FeatureFlagState = {};
	if (existsSync(statePath)) {
		const stored = await readFile(statePath, 'utf-8')
			.then(parseFlagState)
			.catch(() => undefined);
		if (stored) {
			flags = stored;
		} else {
			report.record({
				check: 'flags.state',
				ok: false,
				message: doctorText`Feature flags state file is unreadable`,
			});
		}
	}
	const resolved = resolveFlags(flags);

	for (const key of getRequiredEnvVars(flags)) {
		report.record({
			check: 'env.required',
			subject: key,
			ok: !!env[key],
			message: doctorText`${trusted(key)} is set (required by an active feature)`,
		});
	}

	for (const finding of evaluateSiteUrl(env)) report.record(finding);
	for (const finding of evaluateAcmeSidecar(env)) report.record(finding);

	// SEND PATH — the core capability check. A sending feature with no configured
	// delivery provider is the exact hole that let doctor report "All checks
	// passed" on an install that cannot send a single mail. FAIL (never warn).
	for (const finding of evaluateSendPath(flags, env)) report.record(finding);
	// A configured direct-delivery MTA that cannot reach recipient MX servers is
	// not ready to send. Treat every infrastructure finding as a real doctor
	// failure, including the source-IP-bound TCP/25 checks.
	if (
		needsDeliveryProvider(flags) &&
		isOwnSendProviderKind(env['EMAIL_PROVIDER']) &&
		env['MTA_API_URL']
	) {
		// `owlat doctor` is what the docs tell an operator to run after changing
		// reverse DNS, so re-observe before reporting: the stored verdict can be up
		// to an hour old and would answer about the PTR they just replaced.
		if (options.recheckIdentity !== false) {
			await refreshMtaIdentity(env['MTA_API_URL'], env['MTA_API_KEY']);
		}
		for (const finding of await probeMtaHealth(env['MTA_API_URL'], env)) report.record(finding);
		// Pre-flight IP audit: the operator sees the verdict and the delisting path
		// BEFORE investing hours in DNS. Silent when no audit exists yet.
		for (const finding of await probeIpAudit(env['MTA_API_URL'], env['MTA_API_KEY'])) {
			report.record(finding);
		}
		// The DNS records system mail is still unsigned without. Silent when
		// Convex cannot be asked: the compose checks below report a stopped stack.
		const systemSenderDns = await io
			.convexRun(owlatDir, SYSTEM_SENDER_DNS_FUNCTION)
			.then(parseSystemSenderDnsStatus, () => null);
		for (const finding of systemSenderDnsFindings(systemSenderDns)) report.record(finding);
	}

	const overridePath = join(owlatDir, 'docker-compose.override.yml');
	report.record({
		check: 'compose.override',
		ok: existsSync(overridePath),
		message: doctorText`Compose override present at ${shownInstallFile('docker-compose.override.yml')}`,
	});

	// The install directory is a mount from the host, so this is the host's disk.
	const free = io.freeBytes(owlatDir);
	if (free !== null) {
		const needed = trusted(gib(MIN_FREE_BYTES_FOR_UPDATE));
		const ok = free >= MIN_FREE_BYTES_FOR_UPDATE;
		report.record({
			check: 'host.disk_space',
			ok,
			message: ok
				? doctorText`${trusted(gib(free))} free on the disk of the install directory; an update needs ${needed}`
				: doctorText`Only ${trusted(gib(free))} free on the disk of the install directory: an update is refused below ${needed}, and a full disk stops the stack. \`docker system df\` shows what takes the space, \`docker image prune -a\` removes every image no container uses`,
		});
	}

	// Best-effort docker check via shelling out. A failed `compose ps` (no
	// socket, a stopped daemon) is its own finding: read as an empty list it
	// would report a healthy stack as "0 compose service(s) running".
	const ps = await io.composePs(owlatDir).catch(() => null);
	if (ps === null) {
		report.record({
			check: 'compose.cli',
			ok: false,
			message: doctorText`docker compose not callable from this shell`,
		});
	} else if (ps.code !== 0) {
		const detail = ps.stderr.trim().split('\n')[0] || `exit code ${ps.code}`;
		report.record({
			check: 'compose.docker',
			ok: false,
			message: doctorText`Doctor could not ask Docker about the stack: \`docker compose ps\` failed (${detail}). Check that Docker is running, and run this check as \`owlat doctor\`, which gives it the Docker socket.`,
		});
	} else {
		const services = parseComposePs(ps.stdout);
		report.record({
			check: 'compose.services',
			ok: services.length > 0,
			message: doctorText`${services.length} compose service(s) running`,
		});

		// Being LISTED is not being up. `docker compose ps` reports a container
		// that has been crash-looping for hours exactly like a healthy one, so
		// counting services green-lit an install with a dead service in it.
		// `doctorText` as the format keeps the evaluators' copy code-owned; only
		// docker's values (service, state, status line) are runtime parts.
		for (const finding of evaluateContainerStates(services, doctorText)) {
			report.record({ check: 'containers.health', subject: finding.service, ...finding });
		}

		// VERSION DRIFT — the configured version (.env, which every version
		// surface in the product reports) against the tag each container was
		// actually created from. Advancing .env without recreating the
		// containers leaves the product claiming a version it is not running.
		const configuredVersion = envValue('OWLAT_VERSION', env['OWLAT_VERSION'] ?? '');
		for (const finding of evaluateVersionDrift(services, configuredVersion, doctorText)) {
			report.record({ check: 'version.drift', subject: finding.service, ...finding });
		}
	}

	// The checkout an update leaves behind, against the release that runs. Read
	// from the files alone, so it reports with Docker down too.
	const configured = env['OWLAT_VERSION']?.trim() ?? '';
	const record = await evaluateVersionRecord(owlatDir, configured);
	if (record) report.record(record);
	const source = await evaluateSourceCheckout(owlatDir, configured);
	if (source) report.record(source);
	for (const finding of await evaluateHostScripts(owlatDir, configured)) report.record(finding);

	const activeFeatures = Object.entries(resolved)
		.filter(([, enabled]) => enabled)
		.map(([key]) => key);
	return report.build(activeFeatures, io.now());
}

export async function runDoctor(
	opts: DoctorOptions,
	io: DoctorIo = BUN_DOCTOR_IO
): Promise<number> {
	const json = opts.args?.includes('--json') === true;
	const report = await collectDoctorReport(
		opts.owlatDir,
		io,
		json ? undefined : (check) => io.print(renderDoctorCheckLine(check))
	);
	if (json) {
		io.print(JSON.stringify(report, null, 2));
	} else {
		io.print('');
		io.print(renderDoctorSummary(report));
	}
	return report.ok ? 0 : 1;
}
