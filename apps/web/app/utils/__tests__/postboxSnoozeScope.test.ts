/**
 * Snooze scope: the whole conversation is the default (deferring one message
 * and leaving its siblings in the inbox is the failure mode this fixes), and
 * "just this message" stays available as the secondary choice.
 */
import { describe, it, expect } from 'vitest';
import { POSTBOX_SNOOZE_SCOPE_DEFAULT, resolvePostboxSnoozeScope } from '../postboxSnoozeScope';

describe('resolvePostboxSnoozeScope', () => {
	it('defaults to the whole conversation', () => {
		expect(resolvePostboxSnoozeScope(undefined)).toBe('thread');
		expect(resolvePostboxSnoozeScope(null)).toBe('thread');
		expect(POSTBOX_SNOOZE_SCOPE_DEFAULT).toBe('thread');
	});

	it('passes through both scopes and normalises anything else', () => {
		expect(resolvePostboxSnoozeScope('thread')).toBe('thread');
		expect(resolvePostboxSnoozeScope('message')).toBe('message');
		expect(resolvePostboxSnoozeScope('mailbox')).toBe('thread');
	});
});
