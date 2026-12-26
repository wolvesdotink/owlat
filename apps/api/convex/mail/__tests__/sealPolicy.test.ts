/**
 * Pure Sealed-Mail decision logic — `decideSeal` (dispatch-time) and
 * `deriveSealState` (composer-facing). No crypto, no db: exhaustive coverage of
 * the policy + all-recipients gates and the composer's three states.
 */

import { describe, it, expect } from 'vitest';
import {
	allRecipientsVerified,
	canSendWithSealState,
	unsealedSendNeedsConsent,
	decideSeal,
	deriveSealState,
	toRecipientSealViews,
	type RecipientKeyState,
	type SealInputs,
	type SealState,
} from '../sealPolicy';

const trusted = (address: string, key = `KEY:${address}`): RecipientKeyState => ({
	address,
	outcome: 'trusted',
	pinnedPublicKeyArmored: key,
});

const baseInputs = (over: Partial<SealInputs>): SealInputs => ({
	flagEnabled: true,
	policy: 'auto',
	hasSigningKey: true,
	recipients: [trusted('bob@b.test')],
	...over,
});

describe('mail/sealPolicy · decideSeal', () => {
	it('seals when auto + all recipients trusted + signer present', () => {
		const d = decideSeal(
			baseInputs({ recipients: [trusted('bob@b.test'), trusted('carol@c.test')] })
		);
		expect(d.seal).toBe(true);
		if (d.seal) {
			expect(d.recipientPublicKeysArmored).toEqual(['KEY:bob@b.test', 'KEY:carol@c.test']);
		}
	});

	it('does not auto-seal under the ask policy — it never seals automatically', () => {
		expect(decideSeal(baseInputs({ policy: 'ask' }))).toEqual({
			seal: false,
			reason: 'policy_ask',
		});
	});

	it('never seals with no recipients', () => {
		expect(decideSeal(baseInputs({ recipients: [] }))).toEqual({
			seal: false,
			reason: 'no_recipients',
		});
	});

	it('refuses to seal across an unsigned key change', () => {
		const d = decideSeal(
			baseInputs({
				recipients: [trusted('bob@b.test'), { address: 'eve@e.test', outcome: 'keyChanged' }],
			})
		);
		expect(d).toEqual({ seal: false, reason: 'key_changed' });
	});

	it('sends plaintext when the sender has no signing key', () => {
		expect(decideSeal(baseInputs({ hasSigningKey: false }))).toEqual({
			seal: false,
			reason: 'no_signing_key',
		});
	});
});

describe('mail/sealPolicy · deriveSealState (three states)', () => {
	it('keyChanged — surfaces the rotated addresses', () => {
		const state = deriveSealState(
			'auto',
			[trusted('bob@b.test'), { address: 'eve@e.test', outcome: 'keyChanged' }],
			true
		);
		expect(state).toEqual({ kind: 'keyChanged', addresses: ['eve@e.test'] });
	});

	it('cannotSeal — org policy off', () => {
		expect(deriveSealState('off', [trusted('bob@b.test')], true)).toEqual({
			kind: 'cannotSeal',
			reason: 'policy_off',
		});
	});

	it('cannotSeal — a recipient without a usable key', () => {
		expect(
			deriveSealState(
				'auto',
				[trusted('bob@b.test'), { address: 'dave@d.test', outcome: 'missing' }],
				true
			)
		).toEqual({ kind: 'cannotSeal', reason: 'recipient_no_key' });
	});

	it('cannotSeal — no recipients', () => {
		expect(deriveSealState('auto', [], true)).toEqual({
			kind: 'cannotSeal',
			reason: 'no_recipients',
		});
	});

	it('asks (no_signing_key) while a signer-less send waits on a recipient lookup', () => {
		// Dispatch looks the recipient up and may find a key, which would make
		// this a send that COULD have been sealed: ask before Send, not after.
		const pending: RecipientKeyState = { address: 'dave@d.test', outcome: 'missing' };
		expect(deriveSealState('auto', [pending], false)).toEqual({
			kind: 'cannotSeal',
			reason: 'no_signing_key',
		});
		// A recipient known to be keyless settles it: no seal was possible.
		const keyless: RecipientKeyState = { address: 'erin@e.test', outcome: 'notFound' };
		expect(deriveSealState('auto', [pending, keyless], false)).toEqual({
			kind: 'cannotSeal',
			reason: 'recipient_no_key',
		});
		// An expired "no key" answer is asked again at dispatch: same as pending.
		const expired: RecipientKeyState = {
			address: 'fay@f.test',
			outcome: 'notFound',
			lookupStale: true,
		};
		expect(deriveSealState('auto', [expired], false)).toEqual({
			kind: 'cannotSeal',
			reason: 'no_signing_key',
		});
		// With a signer the pending lookup is ordinary keyless mail for now.
		expect(deriveSealState('auto', [pending], true)).toEqual({
			kind: 'cannotSeal',
			reason: 'recipient_no_key',
		});
	});
});

describe('mail/sealPolicy · explicit plaintext consent', () => {
	it('sends ordinary mail to keyless recipients without a consent step', () => {
		expect(canSendWithSealState({ kind: 'willSeal' }, false)).toBe(true);
		for (const reason of ['recipient_no_key', 'policy_off', 'policy_ask', 'flag_off'] as const) {
			expect(canSendWithSealState({ kind: 'cannotSeal', reason }, false)).toBe(true);
			expect(unsealedSendNeedsConsent(reason)).toBe(false);
		}
	});

	it('asks before a send that could have been sealed goes out in plaintext', () => {
		const unsigned: SealState = { kind: 'cannotSeal', reason: 'no_signing_key' };
		expect(unsealedSendNeedsConsent('no_signing_key')).toBe(true);
		expect(unsealedSendNeedsConsent('key_changed')).toBe(true);
		expect(canSendWithSealState(unsigned, false)).toBe(false);
		expect(canSendWithSealState(unsigned, true)).toBe(true);
	});

	it('never allows an unsigned key change, even with an override', () => {
		const changed: SealState = { kind: 'keyChanged', addresses: ['eve@e.test'] };
		expect(canSendWithSealState(changed, false)).toBe(false);
		expect(canSendWithSealState(changed, true)).toBe(false);
	});
});

/**
 * The composer's per-recipient chip view (plan idea 11). The chips exist to say
 * WHO is blocking encryption, so `hasUsableKey` has to be the same predicate
 * `deriveSealState` and `decideSeal` apply — not a re-reading of `outcome`,
 * which would draw a lock on a `trusted` row whose pinned material is missing.
 */
describe('mail/sealPolicy · toRecipientSealViews', () => {
	it('never carries key material off the server', () => {
		const views = toRecipientSealViews([trusted('bob@b.test')]);
		expect(views).toEqual([
			{ address: 'bob@b.test', outcome: 'trusted', hasUsableKey: true, verified: false },
		]);
		expect(JSON.stringify(views)).not.toContain('KEY:');
	});

	it('preserves the recipient list and its order', () => {
		const recipients = [
			trusted('bob@b.test'),
			{ address: 'carol@c.test', outcome: 'notFound' as const },
			{ address: 'dan@d.test', outcome: 'keyChanged' as const },
		];
		expect(toRecipientSealViews(recipients).map((r) => r.address)).toEqual([
			'bob@b.test',
			'carol@c.test',
			'dan@d.test',
		]);
	});

	it('counts a trusted row without pinned material as keyless, exactly like dispatch', () => {
		const recipients: RecipientKeyState[] = [{ address: 'bob@b.test', outcome: 'trusted' }];
		expect(toRecipientSealViews(recipients)[0]?.hasUsableKey).toBe(false);
		// …and the aggregate agrees: this is the `recipient_no_key` block.
		expect(deriveSealState('auto', recipients, true)).toEqual({
			kind: 'cannotSeal',
			reason: 'recipient_no_key',
		});
	});
});

/**
 * Human verification (plan idea 54) rides on the recipient views so the composer
 * can say "sealed to verified recipients" — and must NEVER leak into the sealing
 * decision itself: an unverified pinned key still seals exactly as it did before
 * the feature existed.
 */
describe('mail/sealPolicy · verification is display, never a seal gate', () => {
	const verified = (address: string): RecipientKeyState => ({
		...trusted(address),
		verified: true,
	});

	it('marks a verified recipient, and only when their key can actually seal', () => {
		const views = toRecipientSealViews([
			verified('bob@b.test'),
			// "Verified" about a key we would not use has no referent, so it is
			// dropped rather than shown next to a recipient we cannot seal to.
			{ address: 'carol@c.test', outcome: 'keyChanged', verified: true },
		]);
		expect(views.map((v) => v.verified)).toEqual([true, false]);
	});

	it('defaults to unverified for a recipient nobody has checked', () => {
		expect(toRecipientSealViews([trusted('bob@b.test')])[0]?.verified).toBe(false);
	});

	it('does not change whether a draft seals', () => {
		const unverifiedState = deriveSealState('auto', [trusted('bob@b.test')], true);
		const verifiedState = deriveSealState('auto', [verified('bob@b.test')], true);
		expect(verifiedState).toEqual(unverifiedState);
		expect(verifiedState.kind).toBe('willSeal');
	});

	it('claims "all verified" only on a unanimous yes', () => {
		expect(allRecipientsVerified(toRecipientSealViews([verified('bob@b.test')]))).toBe(true);
		expect(
			allRecipientsVerified(toRecipientSealViews([verified('bob@b.test'), trusted('dan@d.test')]))
		).toBe(false);
		// Nobody to have verified: not a claim worth making.
		expect(allRecipientsVerified([])).toBe(false);
	});
});
