/**
 * Shared test fixtures for `@owlat/mail-message`. Both `compose.test.ts` and
 * `headers.test.ts` build the same `ComposeMessageInput`, so the builder lives
 * here once instead of being duplicated in each file.
 */

import type { ComposeMessageInput } from '../src/index';

/** A minimal, valid `ComposeMessageInput`; pass `overrides` to vary a single field. */
export function makeInput(overrides: Partial<ComposeMessageInput> = {}): ComposeMessageInput {
	return {
		from: 'sender@owlat.test',
		to: ['rcpt@example.com'],
		subject: 'Weekly update',
		html: '<p>Hello</p>',
		text: 'Hello',
		messageId: '<id@owlat.test>',
		...overrides,
	};
}
