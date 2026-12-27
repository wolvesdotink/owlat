import { hashPassword } from '@owlat/shared/passwordHash';
import type { TestUser } from './fixtures/test-data';

/**
 * `POST /seed/admin`, sent with Node's own `fetch` and never with Playwright's
 * `request` fixture.
 *
 * The call carries the instance secret in `X-Instance-Secret`, and that secret
 * controls the backend. Playwright records every request its own
 * `APIRequestContext` makes, headers included, into the test's trace. CI
 * records no trace (playwright.config.ts), but a request made outside Playwright
 * never reaches one wherever the suite runs. The workflow still scans the
 * report for the secret before uploading it (`scanReportSecrets.ts`).
 *
 * Errors name the status and the response body, never the request headers: an
 * error ends up in the public report.
 */
export async function seedAdmin(options: {
	siteUrl: string;
	instanceSecret: string;
	owner: TestUser;
	fetchImpl?: typeof fetch;
}): Promise<void> {
	const { siteUrl, instanceSecret, owner, fetchImpl = fetch } = options;
	const body = JSON.stringify({
		email: owner.email,
		name: owner.name,
		// Same scrypt parameters the setup CLI uses; the endpoint stores the
		// hash verbatim, so anything else is unreadable to BetterAuth.
		passwordHash: await hashPassword(owner.password),
	});
	const response = await fetchImpl(`${siteUrl}/seed/admin`, {
		method: 'POST',
		headers: { 'X-Instance-Secret': instanceSecret, 'Content-Type': 'application/json' },
		body,
	});

	// 409 = already bootstrapped: a second local run against the same backend.
	// Signing in still proves that the account works.
	if (!response.ok && response.status !== 409) {
		throw new Error(`POST /seed/admin returned ${response.status}: ${await response.text()}.`);
	}
}
