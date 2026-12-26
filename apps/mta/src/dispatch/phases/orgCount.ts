/**
 * Phase: count the message against its organization's send limit.
 *
 * Runs last and takes the final ctx, so mail that another phase keeps waiting
 * does not use up the limit. The count is atomic with a second check: another
 * worker may have taken the org's last place since `orgLimitPhase` looked.
 */

import * as orgLimits from '../../intelligence/orgLimits.js';
import type { Phase } from '../pipeline.js';
import type { CtxWithProviderPressure } from '../types.js';
import { overLimit } from './orgLimit.js';

export const orgCountPhase: Phase<CtxWithProviderPressure, CtxWithProviderPressure> = {
	name: 'org_count',
	async run(deps, ctx) {
		const { organizationId, messageId } = ctx.job;
		const limitCheck = await orgLimits.checkAndIncrement(deps.redis, organizationId, messageId);
		return limitCheck.allowed
			? { kind: 'continue', ctx }
			: overLimit(deps, ctx, limitCheck.retryAfter);
	},
};
