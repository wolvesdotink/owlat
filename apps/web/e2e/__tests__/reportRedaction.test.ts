// @vitest-environment node
/**
 * What the suite itself writes into the public report (the setup's console and
 * network log) carries no JWT and no query string.
 */
import { describe, expect, it } from 'vitest';
import { describeRequest, redactForReport } from '../reportRedaction';

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJkdW1teS11c2VyIn0.ZHVtbXktc2lnbmF0dXJl';

describe('redactForReport', () => {
	it('replaces a JWT and leaves other text alone', () => {
		expect(redactForReport(`Authorization: Bearer ${JWT}, markWelcomed failed`)).toBe(
			'Authorization: Bearer [JWT], markWelcomed failed'
		);
	});
});

describe('describeRequest', () => {
	it('keeps the method, the origin, the path and the outcome, and drops the query', () => {
		expect(
			describeRequest({
				method: 'GET',
				url: `http://127.0.0.1:3211/api/auth/convex/token/${JWT}?code=dummy`,
				outcome: '200 41 ms',
			})
		).toBe('GET http://127.0.0.1:3211/api/auth/convex/token/[JWT] 200 41 ms');
	});
});
