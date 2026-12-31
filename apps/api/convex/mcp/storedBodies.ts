/**
 * Bodies too large for a database row live in file storage, which only an
 * action can read. The HTTP server fills them into a `read_thread` answer here,
 * under the same rules as the bodies the query read itself.
 *
 * Not a Convex function module.
 */

import {
	readMailMessageHtml,
	readMailMessageText,
	type BodyBlobStorageReader,
} from '../lib/messageBody';
import { bodyFields, looksLikeSecurityMail, plainBody, shownSubject } from './mailText';
import type { StoredBody } from './reads';

/** The answer's messages with each stored body in place of its snippet. */
export async function withStoredBodies(
	storage: BodyBlobStorageReader,
	payload: Record<string, unknown>,
	stored: readonly StoredBody[]
): Promise<Record<string, unknown>> {
	const messages = [...(payload['messages'] as Record<string, unknown>[])];
	for (const { index, subject, isSecurityShown, ...ids } of stored) {
		const text = await readMailMessageText(storage, ids);
		const plain = plainBody({ text, html: text ? '' : await readMailMessageHtml(storage, ids) });
		if (!plain) continue;
		const { body: _snippet, body_is_snippet_only: _flag, ...message } = messages[index]!;
		messages[index] =
			!isSecurityShown && looksLikeSecurityMail(subject, plain)
				? {
						...message,
						subject: shownSubject(subject, 'security_mail'),
						body: '',
						text_withheld: 'security_mail',
					}
				: { ...message, ...bodyFields(plain) };
	}
	return { ...payload, messages };
}
