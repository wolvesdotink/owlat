/**
 * The double opt-in mail a pending signup is sent to confirm its address.
 */
import { v, type ObjectType } from 'convex/values';
import { redactEmailAddress } from '@owlat/shared/logRedaction';
import { internalAction, type ActionCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { requireSystemSenderAddress } from '../lib/systemSender';
import { formatFromAddress } from '../lib/emailProviders/domainVerification';
import { linkEmailCopy } from '../lib/linkEmailCopy';
import { singleLine, subscriptionConfirmationEmail } from '../lib/systemEmails';
import { logWarn } from '../lib/runtimeLog';

/** `sendConfirmationEmail`'s arguments. */
export const sendConfirmationEmailArgs = {
	email: v.string(),
	firstName: v.optional(v.string()),
	confirmationToken: v.string(),
	siteUrl: v.string(),
};

/** Send a double opt-in confirmation email. */
export async function sendDoiConfirmation(
	ctx: ActionCtx,
	args: ObjectType<typeof sendConfirmationEmailArgs>
): Promise<{ success: boolean }> {
	// Get team info for the email
	const team = await ctx.runQuery(internal.contacts.confirmationEmailQueries.getTeamInfo, {});

	const teamName = team?.name || 'Newsletter';
	// The team's own address, else the system sender; with neither the
	// scheduled action fails with the reason in the deployment logs.
	const fromEmail = team?.defaultFromEmail || requireSystemSenderAddress();
	const fromName = team?.defaultFromName || teamName;

	// A confirmation is marketing-adjacent mail to a stranger from the default
	// sender, so it takes the sending-domain gate campaigns and automations
	// take: from an unverified domain it would fail DMARC and teach the
	// receiver that this sender is spoofed. The contact stays pending, and
	// "Resend confirmation" sends it once the domain verifies. Account mail
	// (verification, password reset) is NOT gated: an operator must be able
	// to sign in to fix DNS.
	const senderDomain = await ctx.runQuery(
		internal.contacts.confirmationEmailQueries.getSenderDomainVerification,
		{ email: fromEmail }
	);
	if (!senderDomain.verified) {
		logWarn(
			`Double opt-in confirmation not sent: ${senderDomain.error ?? `the domain of ${fromEmail} is not verified`}`
		);
		return { success: false };
	}

	// The only check of this mail that covers a complaint: a relay does not have to
	// know about it, and the built-in mail server lets system mail pass it, because
	// it must not keep a member out of their account.
	const delivery = await ctx.runQuery(
		internal.contacts.confirmationEmailQueries.getConfirmationDelivery,
		{ email: args.email, token: args.confirmationToken }
	);
	if (delivery.isSuppressed) {
		logWarn(
			`Double opt-in confirmation not sent: ${redactEmailAddress(args.email)} is on the suppression list`
		);
		return { success: false };
	}

	const locale = await ctx.runQuery(
		internal.contacts.confirmationEmailQueries.getConfirmationLocale,
		{ token: args.confirmationToken }
	);
	// `lang` opens the page in the language of the mail (middleware/link-locale.ts).
	const confirmationUrl = `${args.siteUrl}/confirm?token=${encodeURIComponent(args.confirmationToken)}&lang=${locale}`;

	// Send through the configured system transport (Send system email module).
	// Routes to whatever delivery provider is configured (MTA / Resend / SES),
	// so it does not need the built-in MTA to be running.
	// A mail refused at the moment goes out later: until the token expires, another
	// signup of the same contact shares it and is not mailed.
	await ctx.runAction(internal.maintenance.systemMail.sendLinkEmail, {
		to: args.email,
		from: formatFromAddress(fromEmail, fromName),
		subject: linkEmailCopy(locale).subscription.subject(singleLine(teamName)),
		content: subscriptionConfirmationEmail(args.firstName, confirmationUrl, teamName, locale),
		// Not the token: the key ends up in logs and in the message id.
		idempotencyKey: crypto.randomUUID(),
		expiresAt: delivery.expiresAt,
		confirmationToken: args.confirmationToken,
	});

	return { success: true };
}

export const sendConfirmationEmail = internalAction({
	args: sendConfirmationEmailArgs,
	handler: async (ctx, args): Promise<{ success: boolean }> => await sendDoiConfirmation(ctx, args),
});
