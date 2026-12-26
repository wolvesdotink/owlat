import { describe, it, expect, expectTypeOf } from 'vitest';
import {
	OwlatError,
	AuthenticationError,
	RateLimitError,
	NotFoundError,
	ValidationError,
	ConflictError,
	ForbiddenError,
	InvalidStateError,
	LimitReachedError,
} from '../src/errors';
import type { AbuseBlockedErrorData, SendingHoldLift } from '../src';
import type { RateLimitInfo } from '../src/types/common';

const rateLimit: RateLimitInfo = { limit: 100, remaining: 99, reset: 1700000000 };

describe('OwlatError', () => {
	it('should store rateLimit when provided', () => {
		const err = new OwlatError('err', 'code', 500, rateLimit);
		expect(err.rateLimit).toEqual(rateLimit);
	});

	it('reads the refusal code from data.reason', () => {
		const err = new AuthenticationError('Invalid API key', 'unauthenticated', undefined, {
			reason: 'invalid_key',
		});
		expect(err.reason).toBe('invalid_key');
		expect(new OwlatError('err', 'internal', 500).reason).toBeUndefined();
		expect(new OwlatError('err', 'internal', 500, undefined, { reason: 3 }).reason).toBeUndefined();
	});
});

describe('AuthenticationError', () => {
	it('should be instanceof OwlatError and Error', () => {
		const err = new AuthenticationError('msg', 'code');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(AuthenticationError);
	});

	it('should store rateLimit', () => {
		const err = new AuthenticationError('msg', 'code', rateLimit);
		expect(err.rateLimit).toEqual(rateLimit);
	});
});

describe('ValidationError', () => {
	it('should be instanceof OwlatError and Error', () => {
		const err = new ValidationError('msg', 'code');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(ValidationError);
	});
});

describe('NotFoundError', () => {
	it('should accept custom code', () => {
		const err = new NotFoundError('Template missing', 'template_not_found');
		expect(err.code).toBe('template_not_found');
	});

	it('should be instanceof OwlatError and Error', () => {
		const err = new NotFoundError('msg');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(NotFoundError);
	});
});

describe('ConflictError', () => {
	it('should accept custom code', () => {
		const err = new ConflictError('Duplicate', 'email_conflict');
		expect(err.code).toBe('email_conflict');
	});

	it('should be instanceof OwlatError and Error', () => {
		const err = new ConflictError('msg');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(ConflictError);
	});
});

describe('ForbiddenError', () => {
	it('exposes the sending hold of an abuse_blocked refusal, with how it lifts', () => {
		const data = {
			reason: 'abuse_blocked',
			status: 'suspended',
			since: '2026-11-20T09:00:00.000Z',
			detail: null,
			lift: { mode: 'admin', condition: null },
		} satisfies AbuseBlockedErrorData;
		const err = new ForbiddenError('Sending is suspended', 'forbidden', undefined, data);
		expect(err.abuseBlocked).toEqual(data);
		expect(err.abuseBlocked?.lift?.mode).toBe('admin');
		expect(
			new ForbiddenError('msg', 'forbidden', undefined, { reason: 'missing_scope' }).abuseBlocked
		).toBeUndefined();
	});

	it('leaves lift undefined for a server older than the lift field', () => {
		const err = new ForbiddenError('Sending is suspended', 'forbidden', undefined, {
			reason: 'abuse_blocked',
			status: 'suspended',
			since: null,
			detail: null,
		});
		expect(err.abuseBlocked?.status).toBe('suspended');
		expect(err.abuseBlocked?.lift).toBeUndefined();
		expectTypeOf<AbuseBlockedErrorData['lift']>().toEqualTypeOf<
			SendingHoldLift | null | undefined
		>();
	});

	it('should be instanceof OwlatError and Error', () => {
		const err = new ForbiddenError('msg');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(ForbiddenError);
	});
});

describe('InvalidStateError', () => {
	it('should be instanceof OwlatError and Error', () => {
		const err = new InvalidStateError('msg');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(InvalidStateError);
	});
});

describe('LimitReachedError', () => {
	it('should be instanceof OwlatError and Error', () => {
		const err = new LimitReachedError('msg');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(LimitReachedError);
	});
});

describe('RateLimitError', () => {
	it('should store rateLimit', () => {
		const err = new RateLimitError('msg', 10, rateLimit);
		expect(err.rateLimit).toEqual(rateLimit);
	});

	it('should be instanceof OwlatError and Error', () => {
		const err = new RateLimitError('msg', 10);
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(OwlatError);
		expect(err).toBeInstanceOf(RateLimitError);
	});
});
