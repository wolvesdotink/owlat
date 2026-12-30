import type { AreaCatalog } from './types';

export const MAILBOXES_CATALOG: AreaCatalog = {
	'mail/mailbox/identity:listOrgMailboxes': {
		summary: 'List the hosted mailboxes of the workspace.',
	},
	'mail/mailbox/identity:create': { summary: 'Create a mailbox for a member.' },
	'mail/mailbox/identity:setDisplayName': { summary: 'Change the display name of a mailbox.' },
	'mail/mailbox/identity:remove': { summary: 'Delete a mailbox.' },
	'mail/mailboxMembers:listShared': { summary: 'List the team inboxes with their members.' },
	'mail/mailboxMembers:createShared': { summary: 'Create a team inbox.' },
	'mail/mailboxMembers:addMember': { summary: 'Add a member to a team inbox.' },
	'mail/mailboxMembers:removeMember': { summary: 'Remove a member from a team inbox.' },
	'mail/mailboxMembers:transferOwnership': { summary: 'Give a team inbox to another owner.' },
	'mail/aliases:list': { summary: 'List the aliases of a mailbox.' },
	'mail/aliases:create': { summary: 'Add an alias to a mailbox.' },
	'mail/aliases:remove': { summary: 'Remove an alias.' },
	'mail/mailboxRequest:listPending': { summary: 'List the members who asked for a mailbox.' },
	'mail/mailboxRequest:provisionFromRequest': { summary: 'Create the mailbox a member asked for.' },
	'mail/mailboxRequest:resolve': { summary: 'Close a mailbox request without creating one.' },
	'mail/memberMailboxStatus:byMembers': { summary: 'Read which kind of mailbox each member uses.' },
	'mail/external/autodiscoverActions:autodiscoverMailServer': {
		summary: 'Look up the mail server settings of an email address.',
		isReadOnly: true,
	},
	'mail/external/accountsActions:testConnection': {
		summary: 'Test the login of an external mailbox. Nothing is stored.',
		secretArgs: ['password', 'smtpPassword'],
	},
	'mail/external/accountsActions:connectShared': {
		summary: 'Connect an external mailbox as a team inbox.',
		secretArgs: ['password', 'smtpPassword'],
	},
	'mail/external/accountsActions:updateCredentialsShared': {
		summary: 'Change the login of an external team inbox.',
		secretArgs: ['password', 'smtpPassword'],
	},
	'mail/external/accountsActions:connectSeed': {
		summary: 'Connect a seed mailbox that checks where mail lands.',
		secretArgs: ['password', 'smtpPassword'],
	},
	'mail/external/accountsSeed:acknowledgeSeedRotation': {
		summary: 'Record that the password of a seed mailbox was changed.',
	},
	'mail/external/accountsSeed:disconnectSeed': {
		summary: 'Disconnect a seed mailbox and forget its password.',
	},
	'mail/external/sharedInbox:getSharedExternalAccount': {
		summary: 'Read the connection of an external team inbox. The password is never shown.',
	},
	'mail/external/syncMode:setSharedSyncMode': {
		summary: 'Set whether an external team inbox syncs both ways.',
	},
	'mail/migrationShared:getStatusShared': {
		summary: 'Read the progress of importing an external team inbox.',
	},
	'mail/migrationShared:startShared': { summary: 'Import the mail of an external team inbox.' },
	'mail/migrationShared:cancelShared': { summary: 'Cancel the import of an external team inbox.' },
	'e2ee/keys:backfillKeys': { summary: 'Create the missing encryption keys of addresses.' },
	'e2ee/lifecycle:rotateAddressKey': { summary: 'Give an address a new encryption key.' },
	'e2ee/lifecycle:reSealVault': {
		summary: 'Encrypt the stored keys again after the server secret changed.',
	},
};
