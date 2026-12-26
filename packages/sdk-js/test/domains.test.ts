import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenError, RateLimitError } from '../src';
import { createTestClient, mockFetch, TEST_RATE_LIMIT_HEADERS } from './helpers';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('DomainsResource', () => {
	it('throws ForbiddenError with missing_scope for a key without status:read', async () => {
		mockFetch({
			status: 403,
			body: {
				error: {
					category: 'forbidden',
					message: 'This API key is missing the required scope: status:read',
					data: { reason: 'missing_scope', scope: 'status:read' },
				},
			},
			headers: TEST_RATE_LIMIT_HEADERS,
		});
		const error = await createTestClient()
			.domains.list()
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ForbiddenError);
		expect((error as ForbiddenError).reason).toBe('missing_scope');
	});

	it('throws RateLimitError for a domain checked less than a minute ago', async () => {
		mockFetch({
			status: 429,
			body: {
				error: {
					category: 'rate_limited',
					message: 'This domain was checked less than a minute ago.',
					data: { reason: 'domain_check_rate_limited' },
				},
			},
			headers: { ...TEST_RATE_LIMIT_HEADERS, 'Retry-After': '45' },
		});
		const error = await createTestClient()
			.domains.verify('news.example.com')
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(RateLimitError);
		expect((error as RateLimitError).reason).toBe('domain_check_rate_limited');
		expect((error as RateLimitError).retryAfter).toBe(45);
	});
});
