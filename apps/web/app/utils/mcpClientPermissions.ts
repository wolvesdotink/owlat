/**
 * What a member chooses for one AI client, as the dialog holds it, and the
 * scopes the backend stores for it (`@owlat/shared/mailAgentScopes`).
 */
import type { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { FunctionReturnType } from 'convex/server';
import {
	MAIL_AGENT_PRESETS,
	MAIL_AGENT_UNATTENDED_SCOPES,
	MAIL_AGENT_WRITE_SCOPES,
	mailAgentPresetOf,
	type MailAgentPermissions,
	type MailAgentPreset,
	type MailAgentScope,
	type MailAgentUnattendedScope,
	type MailAgentWriteScope,
} from '@owlat/shared/mailAgentScopes';

type McpClient = FunctionReturnType<typeof api.mcp.clients.list>[number];

/** What the member chooses for one client. */
export interface McpClientSettings {
	label: string;
	mailboxIds: Id<'mailboxes'>[];
	scopes: MailAgentScope[];
	unattendedScopes: MailAgentUnattendedScope[];
	/** When the connection ends; `null` for never. */
	expiresAt: number | null;
}

/** Not at all, after the member approved it, or right away. */
export type McpScopeMode = 'off' | 'ask' | 'unattended';

export interface McpPermissionChoice {
	modes: Record<MailAgentWriteScope, McpScopeMode>;
	seesSecurityMail: boolean;
	seesSealedMail: boolean;
}

export function isUnattendedScope(scope: MailAgentScope): scope is MailAgentUnattendedScope {
	return (MAIL_AGENT_UNATTENDED_SCOPES as readonly string[]).includes(scope);
}

/**
 * The choice these permissions stand for. While the workspace does not allow
 * unattended writes the backend asks first, so that is what the choice says.
 */
export function mcpChoiceOf(
	{ scopes, unattendedScopes }: MailAgentPermissions,
	isUnattendedAllowed: boolean
): McpPermissionChoice {
	const modeOf = (scope: MailAgentWriteScope): McpScopeMode => {
		if (!scopes.includes(scope)) return 'off';
		const isUnattended =
			isUnattendedAllowed && isUnattendedScope(scope) && unattendedScopes.includes(scope);
		return isUnattended ? 'unattended' : 'ask';
	};
	return {
		modes: {
			'postbox:organize': modeOf('postbox:organize'),
			'postbox:trash': modeOf('postbox:trash'),
			'postbox:draft': modeOf('postbox:draft'),
			'postbox:send': modeOf('postbox:send'),
		},
		seesSecurityMail: scopes.includes('postbox:security-mail'),
		seesSealedMail: scopes.includes('postbox:sealed-mail'),
	};
}

/** The modes that count: a client sends only drafts it wrote, so without drafts it cannot send. */
function effectiveModes(modes: McpPermissionChoice['modes']): McpPermissionChoice['modes'] {
	return modes['postbox:draft'] === 'off' ? { ...modes, 'postbox:send': 'off' } : modes;
}

export function mcpPermissionsOf(choice: McpPermissionChoice): {
	scopes: MailAgentScope[];
	unattendedScopes: MailAgentUnattendedScope[];
} {
	const modes = effectiveModes(choice.modes);
	return {
		scopes: [
			'postbox:read',
			...(choice.seesSecurityMail ? (['postbox:security-mail'] as const) : []),
			...(choice.seesSealedMail ? (['postbox:sealed-mail'] as const) : []),
			...MAIL_AGENT_WRITE_SCOPES.filter((scope) => modes[scope] !== 'off'),
		],
		unattendedScopes: MAIL_AGENT_UNATTENDED_SCOPES.filter((scope) => modes[scope] === 'unattended'),
	};
}

/** The preset a choice is, whatever it says about security and encrypted mail. */
export function mcpPresetOf(choice: McpPermissionChoice): MailAgentPreset | null {
	return mailAgentPresetOf(
		mcpPermissionsOf({ ...choice, seesSecurityMail: false, seesSealedMail: false })
	);
}

export function mcpPresetModes(preset: MailAgentPreset): McpPermissionChoice['modes'] {
	return mcpChoiceOf(MAIL_AGENT_PRESETS[preset], true).modes;
}

/** A time as the local day a date input shows. */
export function dateInputValue(at: number): string {
	const date = new Date(at);
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The last moment of the local day a date input names; null when it names none. */
export function endOfDateInput(value: string): number | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return null;
	return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1).getTime() - 1;
}

function isSameSet(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((entry) => b.includes(entry));
}

/**
 * What an edit changes. Only that is sent: the backend checks every field it
 * gets, so an end date already past, or a mailbox the member lost, would refuse
 * a plain rename.
 */
export function mcpSettingsChanges(
	client: Pick<McpClient, 'label' | 'mailboxes' | 'scopes' | 'unattendedScopes' | 'expiresAt'>,
	settings: McpClientSettings
): Partial<McpClientSettings> {
	const available = client.mailboxes.filter((mailbox) => mailbox.isAvailable);
	const isSameMailboxes = isSameSet(
		available.map((mailbox) => mailbox.mailboxId),
		settings.mailboxIds
	);
	const isSamePermissions =
		isSameSet(client.scopes, settings.scopes) &&
		isSameSet(client.unattendedScopes, settings.unattendedScopes);
	return {
		...(client.label !== settings.label ? { label: settings.label } : {}),
		...(isSameMailboxes ? {} : { mailboxIds: settings.mailboxIds }),
		...(isSamePermissions
			? {}
			: { scopes: settings.scopes, unattendedScopes: settings.unattendedScopes }),
		...((client.expiresAt ?? null) !== settings.expiresAt ? { expiresAt: settings.expiresAt } : {}),
	};
}
