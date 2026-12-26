import { describe, it, expect } from 'vitest';
import { osNotificationSettingsUri } from '../notificationPermission';

describe('osNotificationSettingsUri', () => {
	it('deep-links the notification pane on macOS and Windows', () => {
		expect(osNotificationSettingsUri('mac')).toBe(
			'x-apple.systempreferences:com.apple.preference.notifications'
		);
		expect(osNotificationSettingsUri('windows')).toBe('ms-settings:notifications');
	});

	it('has no single pane to link on Linux', () => {
		expect(osNotificationSettingsUri('linux')).toBeNull();
	});
});
