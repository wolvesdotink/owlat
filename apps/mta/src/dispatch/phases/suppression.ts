/**
 * Phase: recipient suppression check.
 *
 * Drops the attempt (no retry) if the recipient is on the MTA suppression
 * list. The suppression list is auto-populated on hard bounces and
 * complaints — sending to a suppressed address would damage IP reputation.
 *
 * A complaint does not stop system mail: a member who marked a campaign as spam
 * still needs the password reset. The one system mail to somebody without an
 * account, the double opt-in confirmation, is checked in Convex before it gets here.
 *
 * It also withdraws queued marketing mail to a recipient who unsubscribed
 * after the message was handed to this MTA (`intelligence/marketingOptOut.ts`).
 */

import * as suppressionList from '../../intelligence/suppressionList.js';
import { isWithdrawnByMarketingOptOut } from '../../intelligence/marketingOptOut.js';
import type { Phase } from '../pipeline.js';
import type { BasePhaseCtx } from '../types.js';

export const suppressionPhase: Phase<BasePhaseCtx, BasePhaseCtx> = {
	name: 'suppression',
	async run(deps, ctx) {
		const allowComplaint = ctx.job.queueLane === 'system';
		if (await suppressionList.isSuppressed(deps.redis, ctx.job.to, { allowComplaint })) {
			return {
				kind: 'drop',
				status: 'suppressed',
				reason: 'recipient_suppressed',
			};
		}
		if (await isWithdrawnByMarketingOptOut(deps.redis, ctx.job)) {
			return { kind: 'drop', status: 'unsubscribed', reason: 'recipient_unsubscribed' };
		}
		return { kind: 'continue', ctx };
	},
};
