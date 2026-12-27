import { JWT_PATTERN } from './scanReportSecrets';

/**
 * Redact text the suite itself writes into the Playwright report: the setup
 * project's browser console and network log, and the backend's log.
 *
 * The report is a public artifact, and the scan before upload deletes the whole
 * report when it finds a JWT in it (scan-report-secrets.ts). That is right for a
 * leak nobody expected, but the report of a failing run is the one that is
 * needed. So what the suite writes is redacted where it is written, and the scan
 * stays the backstop.
 */

const JWT_GLOBAL = new RegExp(JWT_PATTERN.source, 'g');

/** `text` with every JWT-shaped value replaced by `[JWT]`. */
export function redactForReport(text: string): string {
	return text.replaceAll(JWT_GLOBAL, '[JWT]');
}

/**
 * One request as a line of the setup's network log: method, origin and path,
 * outcome. The query string is dropped, and headers and bodies are never read,
 * so nothing but the path can carry data.
 */
export function describeRequest(request: { method: string; url: string; outcome: string }): string {
	let where = request.url;
	try {
		const url = new URL(request.url);
		where = `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		// Not a URL; redacting the raw text is the best that can be done.
	}
	return redactForReport(`${request.method} ${where} ${request.outcome}`);
}
