/**
 * What an AI client connected to Postbox over MCP may do: the permission
 * vocabulary of a mail connection, shared by the backend that enforces it
 * (`apps/api/convex/mcp/`) and the page a member picks it on.
 *
 * Kept apart from the API key scopes (`auth/apiScopes.ts`). An API key belongs
 * to an admin and reaches workspace data; a mail connection belongs to one
 * member and reaches only their own mailboxes. The `postbox:` prefix keeps the
 * two from being mistaken for each other.
 *
 * Pure.
 */

export const MAIL_AGENT_SCOPES = [
	/** List, search and read mail, drafts, folders and labels. Every connection has it. */
	'postbox:read',
	/** See the text of sign-in codes, password resets and login alerts. */
	'postbox:security-mail',
	/** See the text of mail that travelled end-to-end encrypted. */
	'postbox:sealed-mail',
	/** Read state, stars, archive, move, label, snooze, pin, mute, new folders and labels. */
	'postbox:organize',
	/** Move to Trash or Spam, and back. */
	'postbox:trash',
	/** Create, edit and discard its own drafts. */
	'postbox:draft',
	/** Send its own drafts. */
	'postbox:send',
] as const;

export type MailAgentScope = (typeof MAIL_AGENT_SCOPES)[number];

/** The scopes that change something. Each write asks first unless it is allowed to run unattended. */
export const MAIL_AGENT_WRITE_SCOPES = [
	'postbox:organize',
	'postbox:trash',
	'postbox:draft',
	'postbox:send',
] as const satisfies readonly MailAgentScope[];

export type MailAgentWriteScope = (typeof MAIL_AGENT_WRITE_SCOPES)[number];

/** The write scopes a member may let run without approving each call. Sending never is one. */
export const MAIL_AGENT_UNATTENDED_SCOPES = [
	'postbox:organize',
	'postbox:trash',
	'postbox:draft',
] as const satisfies readonly MailAgentWriteScope[];

export type MailAgentUnattendedScope = (typeof MAIL_AGENT_UNATTENDED_SCOPES)[number];

export interface MailAgentPermissions {
	scopes: readonly MailAgentScope[];
	/** The subset of `scopes` that runs without asking. */
	unattendedScopes: readonly MailAgentUnattendedScope[];
}

/** The starting points the connect dialog offers. None of them opens security or encrypted mail. */
export const MAIL_AGENT_PRESETS = {
	readOnly: { scopes: ['postbox:read'], unattendedScopes: [] },
	assistant: {
		scopes: ['postbox:read', 'postbox:organize', 'postbox:trash', 'postbox:draft', 'postbox:send'],
		unattendedScopes: [],
	},
	inboxManager: {
		scopes: ['postbox:read', 'postbox:organize', 'postbox:trash', 'postbox:draft', 'postbox:send'],
		unattendedScopes: ['postbox:organize', 'postbox:draft'],
	},
} as const satisfies Record<string, MailAgentPermissions>;

export type MailAgentPreset = keyof typeof MAIL_AGENT_PRESETS;

function isSameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((entry) => b.includes(entry));
}

/** The preset these permissions are exactly, or null for a choice of the member's own. */
export function mailAgentPresetOf(permissions: MailAgentPermissions): MailAgentPreset | null {
	const names = Object.keys(MAIL_AGENT_PRESETS) as MailAgentPreset[];
	return (
		names.find(
			(name) =>
				isSameSet(MAIL_AGENT_PRESETS[name].scopes, permissions.scopes) &&
				isSameSet(MAIL_AGENT_PRESETS[name].unattendedScopes, permissions.unattendedScopes)
		) ?? null
	);
}
