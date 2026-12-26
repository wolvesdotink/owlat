'use node';

/**
 * Outbound personal mail — the DISPATCH half for external mailboxes: a SINGLE
 * POST to the mail-sync worker, which relays through the user's own SMTP. It
 * records per-recipient outcomes through `mail.postboxOutboundLifecycle`; the
 * message is already built and stored (`./build.ts`).
 */

import { v } from 'convex/values';
import { validatorDecoder } from '@owlat/worker-protocol/decodeJson';
import { isRecord } from '@owlat/shared/utils/guards';
import type { ActionCtx } from '../../_generated/server';
import { internal } from '../../_generated/api';
import type { Id } from '../../_generated/dataModel';
import { logError } from '../../lib/runtimeLog';
import { sealedBlobUrl } from '../../lib/sealedBlob';
import { getMailSyncConfig } from '../mtaClient';
import { FETCH_TIMEOUTS, fetchWithTimeout } from '../../lib/fetchWithTimeout';
import type { TransitionInput } from '../postboxOutboundLifecycle';

/**
 * One recipient's verdict in the mail-sync worker's `/send` answer. `status` is
 * read as a string so a verdict this build does not know counts as sent, as a
 * missing entry does; only `bounced` is a rejection. `error` is read loosely so
 * a bounce whose message is not text is still a bounce.
 */
const decodeRecipientVerdict = validatorDecoder(
	v.object({ address: v.string(), status: v.string(), error: v.optional(v.any()) })
);

interface RecipientVerdict {
	address: string;
	status: string;
	error?: string;
}

/**
 * The readable per-recipient verdicts of a `/send` answer, plus a path-only
 * description of every part that could not be read. Each entry is checked on
 * its own: a 2xx answer does not by itself mean SMTP accepted the message (the
 * worker answers an SMTPUTF8 refusal with a 2xx that bounces every recipient),
 * so one unreadable entry must not discard the bounces listed next to it.
 */
function readExternalSendVerdicts(body: unknown): {
	verdicts: RecipientVerdict[];
	unreadable: string[];
} {
	if (!isRecord(body)) return { verdicts: [], unreadable: ['$: expected object'] };
	const recipients = body['recipients'];
	if (recipients === undefined) return { verdicts: [], unreadable: [] };
	if (!Array.isArray(recipients)) {
		return { verdicts: [], unreadable: ['$.recipients: expected array'] };
	}
	const entries: unknown[] = recipients;
	const verdicts: RecipientVerdict[] = [];
	const unreadable: string[] = [];
	for (const [i, entry] of entries.entries()) {
		const decoded = decodeRecipientVerdict(entry);
		if (!decoded.ok) {
			unreadable.push(decoded.issue.replace(/^\$/, `$.recipients[${i}]`));
			continue;
		}
		const { address, status, error } = decoded.value;
		verdicts.push({ address, status, ...(typeof error === 'string' ? { error } : {}) });
	}
	return { verdicts, unreadable };
}

/**
 * Dispatch a Sent-folder message through the user's external SMTP via the
 * mail-sync worker. Unlike the per-recipient MTA path, this is a SINGLE POST —
 * the external provider fans out — and SMTP is synchronous, so we map the
 * worker's per-recipient result straight onto the postbox outbound lifecycle
 * (no webhook). The worker fetches the raw .eml from `rawEmlUrl` and APPENDs the
 * sent copy to the remote Sent folder.
 */
export async function dispatchViaExternalWorker(
	ctx: ActionCtx,
	params: {
		externalAccountId: Id<'externalMailAccounts'>;
		mailMessageId: Id<'mailMessages'>;
		fromAddress: string;
		recipients: string[];
		rawStorageId: Id<'_storage'>;
		rfc822MessageId: string;
	}
): Promise<void> {
	// One commit for every recipient's outcome: one `/send` answers them all.
	const commitOutcomes = async (inputs: TransitionInput[]) => {
		await ctx.runMutation(internal.mail.postboxOutboundLifecycle.transitionRecipients, {
			mailMessageId: params.mailMessageId,
			transitions: inputs.map((input, recipientIdx) => ({ recipientIdx, input })),
		});
	};
	const transitionAll = (input: TransitionInput) =>
		commitOutcomes(params.recipients.map(() => input));

	const mailSync = getMailSyncConfig();
	if (!mailSync) {
		// Mis-provisioned external-mail install: the mail.external feature is on but
		// the worker URL/key never reached the Convex runtime. Surface a real
		// delivery failure on every recipient instead of silently leaving the
		// message stuck in `queued` forever (the user sees nothing otherwise).
		logError(
			'[Outbound] MAIL_SYNC_API_URL/MAIL_SYNC_API_KEY not set — external message could not be dispatched. Enable the mail.external profile so setup pushes MAIL_SYNC_API_URL + MAIL_SYNC_API_KEY into the Convex runtime.'
		);
		await transitionAll({
			to: 'failed',
			at: Date.now(),
			errorMessage:
				'External mail worker is not configured (MAIL_SYNC_API_URL / MAIL_SYNC_API_KEY missing).',
			errorCode: 'EXTERNAL_NOT_CONFIGURED',
		});
		return;
	}
	// E8b: the stored `.eml` is sealed at rest, so hand the worker a
	// decrypt-serving proxy URL — it fetches back the PLAINTEXT bytes to APPEND
	// the sent copy remotely, exactly as it did with the bare storage URL.
	const rawEmlUrl = await sealedBlobUrl(ctx.storage, params.rawStorageId, 'message/rfc822');
	if (!rawEmlUrl) {
		logError(`[Outbound] Missing raw .eml for external send of ${params.mailMessageId}`);
		await transitionAll({
			to: 'failed',
			at: Date.now(),
			errorMessage: 'Internal error: raw message body was not available for dispatch.',
			errorCode: 'EXTERNAL_RAW_EML_MISSING',
		});
		return;
	}

	let body: unknown;
	try {
		const res = await fetchWithTimeout(
			`${mailSync.baseUrl}/send`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mailSync.apiKey}` },
				body: JSON.stringify({
					externalAccountId: params.externalAccountId,
					messageId: params.rfc822MessageId,
					from: params.fromAddress,
					recipients: params.recipients,
					rawEmlUrl,
				}),
			},
			FETCH_TIMEOUTS.externalSend
		);
		if (!res.ok) {
			const body = await res.text().catch(() => '');
			logError(`[Outbound] mail-sync /send failed: ${res.status} ${body}`);
			await transitionAll({
				to: 'failed',
				at: Date.now(),
				errorMessage: `mail-sync /send ${res.status}: ${body.slice(0, 200)}`,
				errorCode: 'EXTERNAL_SMTP_HTTP',
			});
			return;
		}
		body = await res.json();
	} catch (err) {
		logError('[Outbound] mail-sync /send error:', err);
		await transitionAll({
			to: 'failed',
			at: Date.now(),
			errorMessage: err instanceof Error ? err.message : String(err),
			errorCode: 'EXTERNAL_SMTP_NETWORK',
		});
		return;
	}

	// Only the parts of the answer that cannot be read fall back to sent, as a
	// missing entry does: they name no recipient this code could bounce. Every
	// readable entry keeps its verdict; the log says what was skipped.
	const { verdicts: perRecipient, unreadable } = readExternalSendVerdicts(body);
	if (unreadable.length > 0) {
		logError(`[Outbound] mail-sync /send answered unreadable verdicts (${unreadable.join('; ')})`);
	}
	const at = Date.now();
	await commitOutcomes(
		params.recipients.map((addr): TransitionInput => {
			const r = perRecipient.find((x) => x.address.toLowerCase() === addr.toLowerCase());
			// A recipient flagged 'bounced' was refused (a per-RCPT rejection, or
			// the worker's SMTPUTF8 refusal of the whole envelope). A recipient with
			// no readable entry defaults to sent: the worker reported no refusal.
			return r && r.status === 'bounced'
				? { to: 'bounced', at, bounceMessage: r.error ?? 'Rejected by SMTP server' }
				: { to: 'sent', at };
		})
	);
}
