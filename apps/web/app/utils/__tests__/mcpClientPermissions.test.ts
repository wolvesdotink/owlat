import { describe, expect, it } from 'vitest';
import type { Id } from '@owlat/api/dataModel';
import {
	dateInputValue,
	endOfDateInput,
	mcpChoiceOf,
	mcpPermissionsOf,
	mcpPresetModes,
	mcpPresetOf,
	mcpSettingsChanges,
} from '../mcpClientPermissions';

const mailbox = (id: string) => id as Id<'mailboxes'>;

describe('the choice of an AI client’s permissions', () => {
	it('stores what the choice says, and reads the same choice back', () => {
		const choice = {
			modes: {
				'postbox:organize': 'unattended',
				'postbox:trash': 'ask',
				'postbox:draft': 'ask',
				'postbox:send': 'off',
			},
			seesSecurityMail: true,
			seesSealedMail: false,
		} as const;
		const permissions = mcpPermissionsOf(choice);
		expect(permissions).toEqual({
			scopes: [
				'postbox:read',
				'postbox:security-mail',
				'postbox:organize',
				'postbox:trash',
				'postbox:draft',
			],
			unattendedScopes: ['postbox:organize'],
		});
		expect(mcpChoiceOf(permissions, true)).toEqual(choice);
	});

	it('says "ask" for what may run unattended while the workspace does not allow it', () => {
		const stored = {
			scopes: ['postbox:read', 'postbox:organize'],
			unattendedScopes: ['postbox:organize'],
		} as const;
		expect(mcpChoiceOf(stored, false).modes['postbox:organize']).toBe('ask');
	});

	it('grants no sending without drafts, since a client sends only its own', () => {
		const modes = { ...mcpPresetModes('assistant'), 'postbox:draft': 'off' } as const;
		const { scopes } = mcpPermissionsOf({ modes, seesSecurityMail: false, seesSealedMail: false });
		expect(scopes).not.toContain('postbox:send');
	});

	it('names the preset whatever the client sees of sensitive mail', () => {
		const modes = mcpPresetModes('inboxManager');
		expect(mcpPresetOf({ modes, seesSecurityMail: true, seesSealedMail: true })).toBe(
			'inboxManager'
		);
		expect(
			mcpPresetOf({
				modes: { ...modes, 'postbox:trash': 'off' },
				seesSecurityMail: false,
				seesSealedMail: false,
			})
		).toBeNull();
	});
});

describe('the end date', () => {
	it('is the last moment of the picked local day', () => {
		const end = endOfDateInput('2027-02-28')!;
		expect(dateInputValue(end)).toBe('2027-02-28');
		expect(dateInputValue(end + 1)).toBe('2027-03-01');
		expect(endOfDateInput('')).toBeNull();
	});
});

describe('what an edit sends', () => {
	const client = {
		label: 'Claude',
		mailboxes: [
			{ mailboxId: mailbox('a'), address: 'a@owlat.test', isAvailable: true },
			{ mailboxId: mailbox('gone'), address: null, isAvailable: false },
		],
		scopes: ['postbox:read' as const],
		unattendedScopes: [],
		expiresAt: 1000,
	};
	const same = {
		label: 'Claude',
		mailboxIds: [mailbox('a')],
		scopes: ['postbox:read' as const],
		unattendedScopes: [],
		expiresAt: 1000,
	};

	it('renames without touching a past end date or a mailbox out of reach', () => {
		expect(mcpSettingsChanges(client, { ...same, label: 'Laptop' }, true)).toEqual({
			label: 'Laptop',
		});
	});

	it('sends both permission lists together, and null to remove the end date', () => {
		expect(
			mcpSettingsChanges(
				client,
				{
					...same,
					scopes: ['postbox:read', 'postbox:draft'],
					expiresAt: null,
				},
				true
			)
		).toEqual({
			scopes: ['postbox:read', 'postbox:draft'],
			unattendedScopes: [],
			expiresAt: null,
		});
	});

	it('keeps what runs without asking through a rename while the workspace does not allow it', () => {
		const stored = {
			...client,
			scopes: ['postbox:read' as const, 'postbox:draft' as const],
			unattendedScopes: ['postbox:draft' as const],
		};
		// What the dialog shows, and so submits: asking first.
		const shown = { ...same, scopes: stored.scopes, label: 'Laptop' };
		expect(mcpSettingsChanges(stored, shown, false)).toEqual({ label: 'Laptop' });
		expect(mcpSettingsChanges(stored, shown, true)).toEqual({
			label: 'Laptop',
			scopes: stored.scopes,
			unattendedScopes: [],
		});
	});
});
