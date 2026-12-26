/**
 * The sending limits of the relays this deployment uses: what each account
 * reports, and what an operator enters for one that reports nothing. Read and
 * saved from the delivery provider page; `relayPacing.ts` reads the rows on
 * every send, so a saved change decides the next one.
 */

import { v } from 'convex/values';
import { adminQuery, authedMutation } from '../lib/authedFunctions';
import { hasPermission, requirePermission } from '../lib/sessionOrganization';
import { recordAuditLog } from '../lib/auditLog';
import { throwInvalidInput } from '../_utils/errors';
import {
	accountUsage,
	CAMPAIGN_SHARE,
	currentAccount,
	effectiveRelayLimits,
} from '../lib/sendProviders/accountLimits';
import { isSendProviderKind, sendProviderCatalogEntry } from '../lib/sendProviders/catalog';
import { configuredRelayKinds } from './relayConfiguration';
import { providerHealthRow, relayLimitsRow, saveRelayLimits } from './relayPacing';

const BOUNDS = {
	maxPerSecond: { min: 1, max: 1_000 },
	maxPer24Hours: { min: 1, max: 100_000_000 },
} as const;

// flag-exempt: relays carry every kind of mail, whichever features are on.
export const list = adminQuery({
	args: {},
	handler: async (ctx) => {
		const now = Date.now();
		const relays = [];
		for (const providerType of await configuredRelayKinds(ctx)) {
			if (!isSendProviderKind(providerType)) continue;
			const entry = sendProviderCatalogEntry(providerType);
			const row = await relayLimitsRow(ctx.db, providerType);
			const health = await providerHealthRow(ctx.db, providerType);
			const { maxPerSecond, maxPer24Hours } = effectiveRelayLimits(row, now);
			const account = currentAccount(row, now);
			relays.push({
				providerType,
				label: entry.label,
				isReadFromAccount: entry.reportsAccountLimits === true,
				readAt: account?.readAt ?? null,
				/** An entered limit applies instead of what the account reports. */
				isLowered:
					account !== undefined &&
					(maxPerSecond !== account.maxPerSecond || maxPer24Hours !== account.maxPer24Hours),
				hasReadFailed: row?.readFailedAt !== undefined,
				maxPerSecond: maxPerSecond ?? null,
				maxPer24Hours: maxPer24Hours ?? null,
				sentLast24Hours: accountUsage(row, health?.sentByHour, now),
				entered: {
					maxPerSecond: row?.operator?.maxPerSecond ?? null,
					maxPer24Hours: row?.operator?.maxPer24Hours ?? null,
				},
			});
		}
		return { relays, bounds: BOUNDS, campaignShare: CAMPAIGN_SHARE };
	},
});

/** Save what an operator entered for one relay. `null` removes a limit. */
// flag-exempt: relays carry every kind of mail, whichever features are on.
export const update = authedMutation({
	args: {
		providerType: v.string(),
		maxPerSecond: v.union(v.number(), v.null()),
		maxPer24Hours: v.union(v.number(), v.null()),
	},
	handler: async (ctx, args, session): Promise<null> => {
		requirePermission(
			hasPermission(session.role, 'settings:manage'),
			'Only owners and admins can change the sending limits of a delivery provider'
		);
		const { providerType } = args;
		if (
			!isSendProviderKind(providerType) ||
			!(await configuredRelayKinds(ctx)).includes(providerType)
		) {
			throwInvalidInput('This delivery provider is not in use');
		}
		for (const field of ['maxPerSecond', 'maxPer24Hours'] as const) {
			const value = args[field];
			const { min, max } = BOUNDS[field];
			if (value !== null && !(Number.isInteger(value) && value >= min && value <= max)) {
				throwInvalidInput(`${field} must be a whole number between ${min} and ${max}`);
			}
		}
		const operator = {
			maxPerSecond: args.maxPerSecond ?? undefined,
			maxPer24Hours: args.maxPer24Hours ?? undefined,
			updatedAt: Date.now(),
			updatedBy: session.userId,
		};
		await saveRelayLimits(ctx, providerType, { operator });
		await recordAuditLog(ctx, {
			userId: session.userId,
			action: 'settings.relay_limits_updated',
			resource: 'settings',
			resourceId: providerType,
			details: {
				providerType,
				maxPerSecond: args.maxPerSecond,
				maxPer24Hours: args.maxPer24Hours,
			},
		});
		return null;
	},
});
