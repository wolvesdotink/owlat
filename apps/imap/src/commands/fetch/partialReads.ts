/**
 * Raw messages held between the chunks of one partial read.
 *
 * Clients fetch a large message as a run of `BODY[]<offset.length>` commands,
 * often 64 KiB each. The backend can only hand out the whole message (it is
 * sealed at rest and decrypted in one piece), so without this every chunk
 * would download all of it again and reading a message would cost its size
 * squared.
 *
 * The cache only saves the download. Callers look a message up by an id they
 * just read from the selected folder, so it never answers for a message the
 * session cannot see, and a message's raw bytes never change under its id.
 * It holds decrypted mail, so an entry lives only while a read is going on:
 * it is dropped when the last chunk is served or when no chunk has been asked
 * for in {@link PARTIAL_READ_TTL_MS}, and all entries together stay within
 * {@link MAX_PARTIAL_READ_BYTES} across every connection.
 */

/** How long a message is kept after the last chunk that used it. */
export const PARTIAL_READ_TTL_MS = 30_000;

/** Bytes held across all connections. A larger message is never kept. */
export const MAX_PARTIAL_READ_BYTES = 64 * 1024 * 1024;

interface HeldMessage {
	/** The download, shared by chunks requested while it is still running. */
	readonly raw: Promise<Buffer | null>;
	/** Set once the download is in; a slow one must not expire on the way. */
	expiry?: ReturnType<typeof setTimeout>;
	/** Bytes counted against the budget; 0 until the download finishes. */
	bytes: number;
}

/** Insertion order is recency: a hit moves the message to the end. */
const held = new Map<string, HeldMessage>();
let heldBytes = 0;

function drop(messageId: string, entry: HeldMessage): void {
	if (held.get(messageId) !== entry) return;
	held.delete(messageId);
	heldBytes -= entry.bytes;
	clearTimeout(entry.expiry);
}

/** Count a finished download against the budget, evicting the least recent. */
function settle(messageId: string, entry: HeldMessage, raw: Buffer | null): void {
	if (held.get(messageId) !== entry) return;
	if (raw === null || raw.length > MAX_PARTIAL_READ_BYTES) {
		drop(messageId, entry);
		return;
	}
	entry.bytes = raw.length;
	heldBytes += raw.length;
	entry.expiry = setTimeout(() => drop(messageId, entry), PARTIAL_READ_TTL_MS);
	entry.expiry.unref();
	for (const [id, other] of held) {
		if (heldBytes <= MAX_PARTIAL_READ_BYTES) break;
		if (other !== entry && other.bytes > 0) drop(id, other);
	}
}

/**
 * The raw bytes of `messageId`, downloaded with `load` unless an earlier chunk
 * already did. `load` resolves to null on failure and must not reject. When
 * the shared download fails (it belongs to a command that may since have been
 * cancelled) this caller runs its own.
 */
export async function readForPartial(
	messageId: string,
	load: () => Promise<Buffer | null>
): Promise<Buffer | null> {
	const known = held.get(messageId);
	if (known) {
		held.delete(messageId);
		held.set(messageId, known);
		known.expiry?.refresh();
		return (await known.raw) ?? (await load());
	}
	const entry: HeldMessage = { raw: load(), bytes: 0 };
	held.set(messageId, entry);
	const raw = await entry.raw;
	settle(messageId, entry, raw);
	return raw;
}

/** Forget a message whose last chunk has been served. */
export function finishPartialRead(messageId: string): void {
	const entry = held.get(messageId);
	if (entry) drop(messageId, entry);
}

/** Bytes currently held, for the tests that pin the budget. */
export function heldPartialReadBytes(): number {
	return heldBytes;
}

/** Drop everything. Tests share one process-wide cache. */
export function forgetPartialReads(): void {
	for (const [id, entry] of held) drop(id, entry);
}
