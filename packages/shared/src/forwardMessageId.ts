/**
 * An automatic forward's id: `pb-fwd-<mailMessageId>-t<hash of the target>`,
 * minted in `apps/api/convex/mail/forwardDelivery.ts`. It names a message the
 * mailbox received, so it has no recipient row for the Postbox outbound
 * lifecycle to move. The MTA lets a late bounce of a forward through by this
 * shape, and the API picks the handler by it.
 */
const FORWARD_MESSAGE_ID = /^pb-fwd-([^-]+)-t[0-9a-f]+$/;

/** The delivered message an automatic forward carries, or null for any other id. */
export function forwardedMessageIdOf(messageId: string): string | null {
	return FORWARD_MESSAGE_ID.exec(messageId)?.[1] ?? null;
}
