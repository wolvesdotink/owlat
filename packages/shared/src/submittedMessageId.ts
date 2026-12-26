/**
 * The id of a message a mail app submitted with an app password:
 * `pb-smtp-<mailboxId>-<hash of message and recipient>`. The API stores no row
 * for such a message, so the id is all it has to find the mailbox that sent it.
 */
const SUBMITTED_MESSAGE_ID = /^pb-smtp-([^-]+)-[0-9a-f]{64}$/;

/** The start of the id, which the submission server completes with the hash. */
export function submittedMessageIdPrefix(mailboxId: string): string {
	return `pb-smtp-${mailboxId}`;
}

/** The mailbox a mail app sent the message from, or null for any other id. */
export function submittingMailboxOf(messageId: string): string | null {
	return SUBMITTED_MESSAGE_ID.exec(messageId)?.[1] ?? null;
}
