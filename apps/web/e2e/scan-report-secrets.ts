/**
 * CI gate before the Playwright report is uploaded (see .github/workflows/e2e.yml).
 *
 *   bun e2e/scan-report-secrets.ts <report-dir> [--stack <checkout>] [--storage-state <file>]
 *
 * With `--stack`, it searches the report for every secret that checkout's dev
 * stack generated and for the backend's admin key (`stackCredentials` in
 * backend.ts, `scanReportSecrets.ts`). With `--storage-state`, it also searches
 * for the session cookies the setup project saved there (`sessionSecrets.ts`).
 * Whatever the arguments, it refuses any JWT-shaped value and any trace archive:
 * the Convex JWT is minted during the run, and a trace records it next to the
 * session cookie.
 *
 * It fails closed: on any finding, and on any error while scanning (an
 * unreadable secrets file or storage state included), it deletes the report and
 * exits 1. The workflow only uploads after this step succeeds, so a report that
 * could not be deleted is not published either.
 *
 * Output names labels and a hashed id per finding (`findingId`), never a
 * secret's value or any path, the report directory's own included: a name can
 * carry an encoded secret.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { devStackPaths } from '../../../scripts/dev-stack/state';
import { stackCredentials } from './backend';
import { findingId, scanReport, type NamedSecret, type SecretFinding } from './scanReportSecrets';
import { storageStateSecrets } from './sessionSecrets';

const USAGE =
	'usage: scan-report-secrets.ts <report-dir> [--stack <checkout>] [--storage-state <file>]';

function parseCli(argv: string[]) {
	try {
		const { positionals, values } = parseArgs({
			args: argv,
			allowPositionals: true,
			options: { stack: { type: 'string' }, 'storage-state': { type: 'string' } },
		});
		return { dir: positionals.length === 1 ? positionals[0] : undefined, values };
	} catch {
		return { dir: undefined, values: {} };
	}
}

const { dir, values } = parseCli(process.argv.slice(2));
const { stack, 'storage-state': storageState } = values;
if (!dir || stack === '' || storageState === '') {
	console.error(USAGE);
	process.exit(2);
}

if (!existsSync(dir)) {
	console.info('No report directory; nothing to scan.');
	process.exit(0);
}

let findings: SecretFinding[];
try {
	const all: NamedSecret[] = [];
	if (stack) {
		all.push(...stackCredentials(devStackPaths(stack)));
		// The backend never started, so there is nothing of it to leak.
		if (all.length === 0) console.info('No stack secrets to search for.');
	}
	if (storageState && existsSync(storageState)) {
		all.push(...storageStateSecrets(readFileSync(storageState, 'utf8')));
	} else if (storageState) {
		// The setup project failed before signing in, so no session cookie exists
		// to search for. Traces, which would hold one, are refused regardless.
		console.info('No storage state saved; no session cookies to search for.');
	}
	findings = scanReport(dir, { secrets: all, jwts: true, traces: true });
} catch {
	// The error could quote a path; it is not printed.
	console.error('::error::Scanning the report failed, so it cannot be published unchecked.');
	findings = [{ file: '.', label: 'unreadable' }];
}

if (findings.length === 0) {
	console.info('No secrets found in the report.');
	process.exit(0);
}

for (const [index, finding] of findings.entries()) {
	const what = finding.label === 'unreadable' ? 'something that could not be read' : finding.label;
	console.error(
		`::error::Report finding ${index + 1}: ${what} at location ${findingId(finding.file)}`
	);
}
try {
	rmSync(dir, { recursive: true, force: true });
	console.error('Deleted the report so it is not uploaded.');
} catch {
	console.error(
		'::error::Could not delete the report; the upload step is skipped because this one failed.'
	);
}
process.exit(1);
