import { describe, expect, it } from 'vitest';
import { PLUGIN_AUTONOMY_GATE_CAPABILITY } from '@owlat/plugin-kit';
import { slackApprovalsPlugin } from '../manifest';

describe('slackApprovalsPlugin manifest', () => {
	it('declares the send-gate capability and nothing beyond it (restrict-only ceiling)', () => {
		expect(slackApprovalsPlugin.capabilities).toEqual([PLUGIN_AUTONOMY_GATE_CAPABILITY]);
	});

	it('ships no in-process contributions (the gate runs out-of-process over the hook)', () => {
		expect(slackApprovalsPlugin.contributes).toBeUndefined();
	});

	it('is disabled by default so binding is an explicit operator action', () => {
		expect(slackApprovalsPlugin.flag?.default).toBe(false);
	});

	it('exposes the Slack signing secret as a redacted secret field', () => {
		const signingSecret = slackApprovalsPlugin.settingsSchema?.find(
			(field) => field.key === 'slackSigningSecret'
		);
		expect(signingSecret?.kind).toBe('secret');
	});
});
