import type { BounceCause } from '@owlat/shared/smtpBlockCategories';
import type { Doc, Id } from '../../_generated/dataModel';
import type { LifecycleReason } from '../../lib/lifecycle';
import type { FallbackReason } from '../../lib/validators/fallbackReason';
import type { OpenAgent } from '../automatedOpens';
import type { ClickAgent } from '../automatedClicks';
import type { Effect } from './effects';

// ============================================================================
// Send lifecycle — shared types.
//
// The public type vocabulary (Send, SendRef, Send status) referenced across the
// reducers / effects / lookups / dispatcher, plus the per-table Doc aliases and
// the reducer's `{ patch, effects, applied }` output shape. See CONTEXT.md
// "Send lifecycle". Kept ctx-free and dependency-light so reducers stay
// directly unit-testable.
// ============================================================================

export type SendKind = 'campaign' | 'transactional';

export type SendRef =
	| { kind: 'campaign'; id: Id<'emailSends'> }
	| { kind: 'transactional'; id: Id<'transactionalSends'> };

export type SendStatus =
	| 'queued'
	| 'sent'
	| 'failed'
	| 'delivered'
	| 'opened'
	| 'clicked'
	| 'bounced'
	| 'complained'
	| 'cancelled';

export type TransitionInput =
	| {
			to: 'sent';
			at: number;
			providerMessageId: string;
			providerType?: string;
			/** Why the fallback carried it; absent for the provider the route chose. */
			fallbackReason?: FallbackReason;
	  }
	| { to: 'failed'; at: number; errorMessage: string; errorCode: string }
	// Campaign sends only: withdrawn before any transport had it.
	| { to: 'cancelled'; at: number }
	| { to: 'delivered'; at: number }
	// `agent` is the coarse client class of a pixel fetch (see
	// `delivery/automatedOpens.ts`); absent for provider-reported opens.
	| { to: 'opened'; at: number; agent?: OpenAgent }
	// `agent` is the coarse client class of a tracked-link request (see
	// `delivery/automatedClicks.ts`); absent for provider-reported clicks.
	| { to: 'clicked'; at: number; url: string; agent?: ClickAgent }
	| {
			to: 'bounced';
			at: number;
			bounceType: 'hard' | 'soft';
			/** `sender`: the receiver refused our identity, so the address is kept. */
			bounceCause?: BounceCause;
			bounceMessage?: string;
	  }
	| { to: 'complained'; at: number };

export type TransitionOutcome =
	| {
			ok: true;
			applied: 'transitioned' | 'recorded' | 'duplicate';
			from: SendStatus;
			to: SendStatus;
			contactEmail: string;
	  }
	| {
			ok: false;
			// `illegal_edge` / `terminal` come from the generic lifecycle core;
			// the two literals below are this module's own.
			reason: LifecycleReason<'send_not_found' | 'invalid_for_kind'>;
			from?: SendStatus;
			to?: SendStatus;
	  };

export type EmailSendDoc = Doc<'emailSends'>;
export type TransactionalSendDoc = Doc<'transactionalSends'>;

export type ReducerResult = {
	patch: Record<string, unknown>;
	effects: Effect[];
	applied: 'transitioned' | 'recorded' | 'duplicate';
	from: SendStatus;
	to: SendStatus;
};

/**
 * Test previews need the durable lifecycle for authenticated routing re-entry,
 * but must not become customer/product telemetry or recipient suppression.
 * Keep the patch/status evidence and erase only the declarative side effects.
 */
export function withoutTestSendEffects<T extends { effects: Effect[] }>(
	send: EmailSendDoc | TransactionalSendDoc,
	ref: SendRef,
	result: T
): T {
	return ref.kind === 'transactional' && (send as TransactionalSendDoc).kind === 'test'
		? { ...result, effects: [] }
		: result;
}
