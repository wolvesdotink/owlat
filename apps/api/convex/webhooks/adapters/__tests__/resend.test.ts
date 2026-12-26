import { describe, it, expect } from 'vitest';
import { classifyResendBounce, resendAdapter, verifySvixHeaders } from '../resend';
import { addressEffects, readBounceFixtures } from './bounceAddressEffects';

describe('classifyResendBounce', () => {
	it('classifies user-unknown patterns as hard', () => {
		expect(classifyResendBounce('user unknown')).toBe('hard');
		expect(classifyResendBounce('Mailbox not found')).toBe('hard');
		expect(classifyResendBounce('account has been disabled')).toBe('hard');
	});

	it('classifies temporary/quota patterns as soft', () => {
		expect(classifyResendBounce('mailbox full')).toBe('soft');
		expect(classifyResendBounce('over quota')).toBe('soft');
		expect(classifyResendBounce('try again later')).toBe('soft');
	});

	it('defaults to soft for ambiguous text', () => {
		expect(classifyResendBounce('something weird happened')).toBe('soft');
		expect(classifyResendBounce('')).toBe('soft');
	});

	it('biases toward soft when both patterns match', () => {
		// `rejected` is hard but `try again later` is soft — soft wins.
		expect(classifyResendBounce('rejected, try again later')).toBe('soft');
	});

	it('now classifies the broader permanent-failure patterns shared with the MTA as hard', () => {
		// These were previously (incorrectly) classified soft on the Resend path —
		// they are permanent failures that should blocklist the address.
		expect(classifyResendBounce('user not found')).toBe('hard');
		expect(classifyResendBounce('mailbox unavailable')).toBe('hard');
		expect(classifyResendBounce('relay denied')).toBe('hard');
		expect(classifyResendBounce('5.1.1 user does not exist')).toBe('hard');
	});

	it('treats greylisting as soft', () => {
		expect(classifyResendBounce('greylisted, try again')).toBe('soft');
	});
});

// ─── Svix signature verification ───────────────────────────────────────────

const TEST_SECRET_BASE64 = 'YWJjZGVmZ2hpamtsbW5vcA=='; // 16-byte base64
const TEST_SECRET = `whsec_${TEST_SECRET_BASE64}`;

async function signWithTestSecret(
	svixId: string,
	timestamp: string,
	body: string
): Promise<string> {
	const signedContent = `${svixId}.${timestamp}.${body}`;
	const secretBytes = Uint8Array.from(atob(TEST_SECRET_BASE64), (c) => c.charCodeAt(0));
	const key = await crypto.subtle.importKey(
		'raw',
		secretBytes as BufferSource,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedContent));
	return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

describe('verifySvixHeaders', () => {
	const now = 1_700_000_000;
	const body = '{"type":"email.bounced","data":{"email_id":"em_123"}}';
	const svixId = 'msg_test_123';

	it('accepts a valid signature', async () => {
		const ts = String(now);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(body, svixId, ts, `v1,${sig}`, TEST_SECRET, now);
		expect(ok).toBe(true);
	});

	it('accepts when one of multiple signatures matches', async () => {
		const ts = String(now);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(body, svixId, ts, `v1,wrongsig v1,${sig}`, TEST_SECRET, now);
		expect(ok).toBe(true);
	});

	it('rejects a tampered body', async () => {
		const ts = String(now);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(
			body + 'tampered',
			svixId,
			ts,
			`v1,${sig}`,
			TEST_SECRET,
			now
		);
		expect(ok).toBe(false);
	});

	it('rejects timestamps older than 5 minutes (replay)', async () => {
		const old = now - 400; // 6m40s ago
		const ts = String(old);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(body, svixId, ts, `v1,${sig}`, TEST_SECRET, now);
		expect(ok).toBe(false);
	});

	it('rejects timestamps too far in the future', async () => {
		const future = now + 400;
		const ts = String(future);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(body, svixId, ts, `v1,${sig}`, TEST_SECRET, now);
		expect(ok).toBe(false);
	});

	it('rejects unparseable timestamp', async () => {
		const sig = await signWithTestSecret(svixId, 'not-a-number', body);
		const ok = await verifySvixHeaders(body, svixId, 'not-a-number', `v1,${sig}`, TEST_SECRET, now);
		expect(ok).toBe(false);
	});

	it('rejects an invalid signature value', async () => {
		const ts = String(now);
		const ok = await verifySvixHeaders(body, svixId, ts, 'v1,definitelynotvalid', TEST_SECRET, now);
		expect(ok).toBe(false);
	});

	it('rejects a malformed signature header (no version prefix)', async () => {
		const ts = String(now);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(
			body,
			svixId,
			ts,
			sig, // missing "v1," prefix and comma
			TEST_SECRET,
			now
		);
		expect(ok).toBe(false);
	});

	it('enforces the tolerance it is given rather than its own default', async () => {
		// The host verifier registry passes the window the `svix` bundle DECLARES.
		// A declaration narrower than the 5-minute default must reject inside it…
		const recent = String(now - 120);
		const recentSig = await signWithTestSecret(svixId, recent, body);
		expect(
			await verifySvixHeaders(body, svixId, recent, `v1,${recentSig}`, TEST_SECRET, now, 60)
		).toBe(false);

		// …and a wider one must accept outside it.
		const old = String(now - 400);
		const oldSig = await signWithTestSecret(svixId, old, body);
		expect(await verifySvixHeaders(body, svixId, old, `v1,${oldSig}`, TEST_SECRET, now, 600)).toBe(
			true
		);
	});

	it('rejects a malformed secret (invalid base64)', async () => {
		const ts = String(now);
		const sig = await signWithTestSecret(svixId, ts, body);
		const ok = await verifySvixHeaders(
			body,
			svixId,
			ts,
			`v1,${sig}`,
			'whsec_!!!not-base64!!!',
			now
		);
		expect(ok).toBe(false);
	});
});

describe('resendAdapter.parseEvent — complaints', () => {
	function complaint(to: string[]): string {
		return JSON.stringify({
			type: 'email.complained',
			created_at: '2026-07-10T00:00:00.000Z',
			data: {
				created_at: '2026-07-10T00:00:00.000Z',
				email_id: 're-msg-1',
				from: 'news@owlat.example',
				to,
				subject: 'Hello',
			},
		});
	}

	it('names the provider and carries the complainer when the message had one recipient', () => {
		expect(resendAdapter.parseEvent(complaint(['complainer@example.com']))).toEqual({
			kind: 'email.complained',
			providerMessageId: 're-msg-1',
			at: Date.parse('2026-07-10T00:00:00.000Z'),
			providerType: 'resend',
			recipient: 'complainer@example.com',
		});
	});

	it('refuses a complaint whose consumed fields have the wrong type', () => {
		const body = JSON.stringify({
			type: 'email.complained',
			created_at: '2026-07-10T00:00:00.000Z',
			data: { email_id: 7, to: ['complainer@example.com'] },
		});
		expect(() => resendAdapter.parseEvent(body)).toThrow(
			'resend webhook: $.data.email_id: expected string'
		);
		expect(() => resendAdapter.parseEvent(complaint([42 as unknown as string]))).toThrow(
			'resend webhook: $.data.to[0]: expected string'
		);
	});

	it('still acknowledges an event kind it ignores without checking its data', () => {
		const opened = JSON.stringify({ type: 'email.opened', data: { email_id: 7, click: 'x' } });
		expect(resendAdapter.parseEvent(opened)).toBeNull();
		// The envelope itself is checked for every kind.
		expect(() => resendAdapter.parseEvent(JSON.stringify({ type: 'email.opened' }))).toThrow(
			'resend webhook: $.data: missing'
		);
	});

	it('names no complainer when the message had several recipients', () => {
		const event = resendAdapter.parseEvent(complaint(['one@example.com', 'two@example.com']));
		expect(event).toMatchObject({ kind: 'email.complained', providerType: 'resend' });
		expect(event).not.toHaveProperty('recipient');
	});
});

describe('resendAdapter — who a bounce is about', () => {
	// Resend reports Amazon SES's bounce type and subtype, and the receiver's
	// replies in `diagnosticCode`.
	const RESEND_BOUNCES = readBounceFixtures('resend');
	const parse = (name: string) => resendAdapter.parseEvent(JSON.stringify(RESEND_BOUNCES[name]));

	it.each(['permanentSuppressed', 'permanentGeneralNoSuchMailbox'])(
		'%s is the recipient’s and blocklists the address',
		(name) => {
			const event = parse(name);
			expect(event).toMatchObject({ kind: 'email.bounced', bounceCause: 'recipient' });
			expect(addressEffects(event)).toContain('blocklist_insert');
		}
	);

	it.each([
		'permanentGeneralIpBlocked',
		'permanentGeneralPolicyWithoutCode',
		'transientContentRejected',
	])('%s neither blocklists nor counts toward suppression', (name) => {
		const event = parse(name);
		expect(event).toMatchObject({ kind: 'email.bounced', bounceCause: 'sender' });
		expect(addressEffects(event)).toEqual([]);
	});
});
