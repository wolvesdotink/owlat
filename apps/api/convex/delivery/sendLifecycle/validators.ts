import { v } from 'convex/values';
import { bounceCauseValidator, bounceTypeValidator } from '../../lib/literalValidators';
import { fallbackReasonValidator } from '../../lib/validators/fallbackReason';
import { openAgentValidator } from '../automatedOpens';
import { clickAgentValidator } from '../automatedClicks';

/** The wire form of `TransitionInput` (./types), which every lifecycle mutation takes. */
export const transitionInputValidator = v.union(
	v.object({
		to: v.literal('sent'),
		at: v.number(),
		providerMessageId: v.string(),
		providerType: v.optional(v.string()),
		fallbackReason: v.optional(fallbackReasonValidator),
	}),
	v.object({
		to: v.literal('failed'),
		at: v.number(),
		errorMessage: v.string(),
		errorCode: v.string(),
	}),
	v.object({ to: v.literal('cancelled'), at: v.number() }),
	v.object({ to: v.literal('delivered'), at: v.number() }),
	v.object({ to: v.literal('opened'), at: v.number(), agent: v.optional(openAgentValidator) }),
	v.object({
		to: v.literal('clicked'),
		at: v.number(),
		url: v.string(),
		agent: v.optional(clickAgentValidator),
	}),
	v.object({
		to: v.literal('bounced'),
		at: v.number(),
		bounceType: bounceTypeValidator,
		bounceCause: v.optional(bounceCauseValidator),
		bounceMessage: v.optional(v.string()),
	}),
	v.object({ to: v.literal('complained'), at: v.number() })
);
