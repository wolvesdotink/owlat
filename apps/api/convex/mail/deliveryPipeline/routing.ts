/**
 * Personal-mail delivery pipeline — the pure routing decisions.
 *
 * Three side-effect-free steps `mail/delivery.ts::deliverToMailbox` runs
 * between the dedup check and the row insert: fill in a missing spam verdict,
 * reduce the user's filter matches to a delivery decision, and settle the
 * DMARC/ARC verdict that picks Inbox vs Spam. They read no `ctx` — the caller
 * loads the filter rows and the instance settings and hands them in — so each
 * is directly unit-testable and the mutation keeps a single readable flow.
 */

import { DEFAULT_TRUSTED_ARC_FORWARDERS, shouldArcOverrideDmarc } from '@owlat/shared/arcTrust';
import { emailDomain, isUnprovenSpfFail } from '@owlat/shared/spfAlignment';
import { scanContent } from '@owlat/email-scanner';
import { extractEmail } from '../../lib/emailAddress';
import { evaluateFilters } from '../filters';
import { isHookFilter } from '../filterValidation';
import type { Doc, Id } from '../../_generated/dataModel';

type ExclusiveWinners = NonNullable<Doc<'mailArrivalRecords'>['exclusiveWinners']>;

/**
 * What the manual pass handed the arrival rules hook (§6.2): the exclusive
 * actions it applied (`exclusiveWinners`, source `manual`) and, when a filter
 * stopped processing, that filter's priority (later filters do not run).
 */
export interface ManualPassOutcome {
	winners: ExclusiveWinners;
	stoppedAtPriority?: number;
}

/**
 * Content/spam scan for personal mailboxes.
 *
 * The MTA only runs @owlat/email-scanner on the OUTBOUND path, so mail
 * delivered into a hosted (Postbox) mailbox arrives with no spam/phishing
 * scoring at all. Score it here when the inbound pipeline did not already
 * supply a verdict, so personal inboxes get the same keyword / phishing-URL /
 * caps-abuse scoring outbound mail does. An MTA-supplied verdict (when present)
 * always wins — we only fill the gap.
 *
 * The delivery mutation scans an inline body. It cannot read one stored as a
 * blob, so the ingest action scans that and hands over the verdict
 * (`ingest.ts scanLongBody`).
 */
export function resolveSpamVerdict(input: {
	subject: string;
	bodyHtml?: string;
	bodyText?: string;
	from: string;
	replyTo?: string;
	spamScore?: number;
	spamVerdict?: 'ham' | 'spam' | 'quarantine';
}): { spamScore?: number; spamVerdict?: 'ham' | 'spam' | 'quarantine' } {
	if (input.spamScore != null || input.spamVerdict != null) {
		return { spamScore: input.spamScore, spamVerdict: input.spamVerdict };
	}
	const scan = scanContent(input.subject, input.bodyHtml || '', {
		from: input.from,
		replyTo: input.replyTo,
		// The reader shows the text part only without an HTML part, and as it is
		// written: a comment or a tag in it hides nothing.
		...(input.bodyHtml ? {} : { plainText: input.bodyText }),
	});
	return {
		spamScore: scan.score,
		// `blocked` (score >= 40) is high enough confidence to route to Spam;
		// `suspicious`/`clean` stay in the inbox but keep their numeric score.
		spamVerdict: scan.level === 'blocked' ? 'spam' : 'ham',
	};
}

/**
 * Reduce the user's matching filter rules to a delivery decision: an override
 * folder, flags, labels, an inbox section, filter-level forward targets, and the
 * two short-circuits (`discard` drops the message entirely; `delete`, or a
 * `discard` in a filter that also forwards, routes it to Trash).
 *
 * MANUAL filters only: plain-language, Fix and AI-conditioned filters run in
 * the arrival rules hook after the insert (`mail/rules/rulesPass.ts`, §6.2).
 * `manualPass` is what that hook needs to rank its own exclusive actions.
 */
export function resolveFilterOutcome(
	allFilters: Doc<'mailFilters'>[],
	message: Parameters<typeof evaluateFilters>[1]
): {
	isDiscarded: boolean;
	isTrashed: boolean;
	folderId?: Id<'mailFolders'>;
	labelIds: Id<'mailLabels'>[];
	flagSeen: boolean;
	flagFlagged: boolean;
	pinnedSection?: string;
	filterForwardTo: string[];
	manualPass: ManualPassOutcome;
} {
	const filters = allFilters.filter((filter) => !isHookFilter(filter));
	const evalResult = evaluateFilters(filters, message);
	// A forward is sent from the stored message, for days if it has to wait. So a
	// filter that forwards and discards files into Trash instead of dropping. A
	// discard by any other filter still drops the message.
	const forwardingFilters = new Set(
		evalResult.actions.filter((a) => a.type === 'forward' && a.forwardTo).map((a) => a.filterId)
	);
	const isForwardedToo = (action: { filterId?: Id<'mailFilters'> }) =>
		forwardingFilters.has(action.filterId);
	const moveAction = evalResult.actions.find((a) => a.type === 'moveToFolder');
	// A message has ONE section — the first `pinToSection` in priority order wins,
	// exactly like `moveToFolder`. Two rules that both claim a message are a
	// precedence question the user already answers by ordering their filters.
	const pinAction = evalResult.actions.find(
		(a) => a.type === 'pinToSection' && (a.sectionName ?? '').length > 0
	);
	// sendToDigest / placeInUpdates / placeInNeedsMe / archiveAfter / notify are
	// explicit no-ops in this manual pass (a manual filter cannot carry them).
	const winners: ExclusiveWinners = {};
	if (moveAction?.folderId && moveAction.filterId && moveAction.priority !== undefined) {
		winners.folder = {
			source: 'manual',
			filterId: moveAction.filterId,
			priority: moveAction.priority,
			folderId: moveAction.folderId,
		};
	}
	if (pinAction?.filterId && pinAction.priority !== undefined) {
		winners.section = {
			source: 'manual',
			filterId: pinAction.filterId,
			priority: pinAction.priority,
		};
	}
	const stopper = evalResult.stopped
		? evalResult.matchedFilterIds[evalResult.matchedFilterIds.length - 1]
		: undefined;
	const stoppedAtPriority = filters.find((filter) => filter._id === stopper)?.priority;
	return {
		manualPass: { winners, ...(stoppedAtPriority !== undefined ? { stoppedAtPriority } : {}) },
		pinnedSection: pinAction?.sectionName,
		// `discard` short-circuits — the caller drops the message entirely (and
		// its staged storage blob) without writing it anywhere.
		isDiscarded: evalResult.actions.some((a) => a.type === 'discard' && !isForwardedToo(a)),
		isTrashed: evalResult.actions.some(
			(a) => a.type === 'delete' || (a.type === 'discard' && isForwardedToo(a))
		),
		folderId: moveAction?.folderId,
		labelIds: evalResult.actions
			.filter((a) => a.type === 'addLabel')
			.map((a) => a.labelId)
			.filter((id): id is Id<'mailLabels'> => !!id),
		flagSeen: evalResult.actions.some((a) => a.type === 'markRead'),
		flagFlagged: evalResult.actions.some((a) => a.type === 'markFlagged'),
		filterForwardTo: evalResult.actions
			.filter((a) => a.type === 'forward' && a.forwardTo)
			.map((a) => a.forwardTo as string),
	};
}

/**
 * The settled DMARC verdict where it differs from the raw one.
 *
 * ONE member, and that is the point: the only thing that overrides a raw DMARC
 * verdict on this path is a trusted forwarder's valid ARC seal. Spelled as a
 * type rather than `string` because five sites carry this value between the
 * router, both delivery routes and the capture gate, and the gate decides on
 * `=== 'arc'` — with `string` a typo at any one of them compiles and silently
 * stops rescuing forwarded mail.
 */
export type DmarcOverride = 'arc';

/**
 * Settle the inbound DMARC verdict, including the ARC rescue.
 *
 * ARC rescue (RFC 8617, Sealed Mail A5): a mailing-list / forwarder that broke
 * the author's DKIM makes DMARC fail even for legitimate mail. When a TRUSTED
 * forwarder sealed a VALID chain (`cv=pass`) attesting the original passed,
 * honour that attestation — suppress the Spam routing and record
 * `dmarcOverride: 'arc'` + the sealer so the reader's badge can say "verified
 * via forwarder". Trust is decided HERE against the operator's editable
 * allow-list (unset ⇒ the seeded defaults); an explicit `[]` disables the
 * override. The predicate is shared with the MTA so the two sides never fork on
 * what "trusted rescue" means. The override only APPLIES to an actual DMARC
 * fail or an SPF hard fail that nothing outweighs — the only verdicts there is
 * anything to rescue. A message that
 * passed DMARC on its own (or where DMARC was not evaluated) keeps its own
 * verdict, so a direct-pass forward is never mislabelled "verified via
 * forwarder".
 *
 * A DMARC fail (RFC 7489) routes to Spam only when the From-domain owner
 * published an enforcing policy (`quarantine`/`reject`). A `p=none` fail is
 * monitor-only — record the verdict but do not move the message. An SPF hard fail
 * that neither DMARC nor an aligned DKIM signature outweighs routes to Spam under
 * any policy. The MTA refuses such mail itself, except when an ARC chain attests
 * the original: whether that sealer is trusted is known only here. A permanent
 * DMARC evaluation error is independently fail-closed: malformed/ambiguous From
 * identifiers have no trustworthy domain from which to obtain a policy and must
 * not land in Inbox merely because policy lookup is impossible.
 */
export function resolveDmarcRouting(
	auth: {
		from: string;
		spfResult?: string;
		dkimResult?: string;
		dkimSigningDomain?: string;
		dmarcResult?: string;
		dmarcPolicy?: string;
		arcCv?: string;
		arcSealerDomain?: string;
		arcAttestsOriginalPass?: boolean;
	},
	trustedForwarders: string[] | undefined
): { dmarcOverride?: DmarcOverride; arcSealer?: string; isDmarcQuarantine: boolean } {
	const forwarders = trustedForwarders ?? DEFAULT_TRUSTED_ARC_FORWARDERS;
	const isSpfFail = isUnprovenSpfFail({
		...auth,
		fromDomain: emailDomain(extractEmail(auth.from)),
	});
	const isArcRescued =
		auth.dmarcResult !== 'permerror' &&
		(auth.dmarcResult === 'fail' || isSpfFail) &&
		shouldArcOverrideDmarc(
			{
				arcCv: auth.arcCv,
				arcSealerDomain: auth.arcSealerDomain,
				arcAttestsOriginalPass: auth.arcAttestsOriginalPass,
			},
			forwarders
		);
	return {
		dmarcOverride: isArcRescued ? 'arc' : undefined,
		arcSealer: isArcRescued ? auth.arcSealerDomain : undefined,
		isDmarcQuarantine:
			auth.dmarcResult === 'permerror' ||
			(!isArcRescued &&
				(isSpfFail ||
					(auth.dmarcResult === 'fail' &&
						(auth.dmarcPolicy === 'quarantine' || auth.dmarcPolicy === 'reject')))),
	};
}
