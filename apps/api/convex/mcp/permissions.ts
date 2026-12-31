/**
 * What a mail connection may do: its scopes, which tool needs which, and
 * whether a write runs at once or waits for the owner.
 *
 * Pure. The live half (flags, membership, mailbox) is `mcp/access.ts`.
 */

import {
	MAIL_AGENT_WRITE_SCOPES,
	type MailAgentScope,
	type MailAgentUnattendedScope,
	type MailAgentWriteScope,
} from '@owlat/shared/mailAgentScopes';
import type { Doc } from '../_generated/dataModel';
import {
	isMcpWriteTool,
	type McpClientAccess,
	type McpToolName,
	type McpWriteToolName,
} from '../lib/validators/mcp';

export type McpScopes = ReadonlySet<MailAgentScope>;

/** What `read_write` meant before scopes. It never covered Trash. */
const LEGACY_READ_WRITE: readonly MailAgentScope[] = [
	'postbox:read',
	'postbox:organize',
	'postbox:draft',
	'postbox:send',
];

/** A connection's scopes; a row made before scopes gets what its level allowed, all of it asking first. */
export function scopesOf(client: Pick<Doc<'mcpClients'>, 'scopes' | 'access'>): MailAgentScope[] {
	if (client.scopes) return client.scopes;
	return client.access === 'read_write' ? [...LEGACY_READ_WRITE] : ['postbox:read'];
}

/** The level a page of the previous release shows for these scopes. */
export function accessLevelOf(scopes: readonly MailAgentScope[]): McpClientAccess {
	return MAIL_AGENT_WRITE_SCOPES.some((scope) => scopes.includes(scope)) ? 'read_write' : 'read';
}

const TOOL_SCOPES: Record<McpWriteToolName, MailAgentWriteScope> = {
	mark_threads: 'postbox:organize',
	star_threads: 'postbox:organize',
	archive_threads: 'postbox:organize',
	unarchive_threads: 'postbox:organize',
	move_threads: 'postbox:organize',
	label_threads: 'postbox:organize',
	snooze_threads: 'postbox:organize',
	unsnooze_threads: 'postbox:organize',
	pin_threads: 'postbox:organize',
	mute_threads: 'postbox:organize',
	create_folder: 'postbox:organize',
	create_label: 'postbox:organize',
	trash_threads: 'postbox:trash',
	restore_threads: 'postbox:trash',
	report_spam: 'postbox:trash',
	not_spam: 'postbox:trash',
	create_draft: 'postbox:draft',
	update_draft: 'postbox:draft',
	discard_draft: 'postbox:draft',
	send_draft: 'postbox:send',
};

export function scopeOfTool(tool: McpWriteToolName): MailAgentWriteScope {
	return TOOL_SCOPES[tool];
}

/** May a connection with these scopes call this tool? */
export function isToolAllowed(scopes: McpScopes, tool: McpToolName): boolean {
	if (isMcpWriteTool(tool)) return scopes.has(TOOL_SCOPES[tool]);
	// These two report on writes and mean nothing to a connection without any.
	if (tool === 'get_action_status' || tool === 'list_pending_actions') {
		return MAIL_AGENT_WRITE_SCOPES.some((scope) => scopes.has(scope));
	}
	return scopes.has('postbox:read');
}

/** `off` refuses, `ask` waits for the owner, `allow` runs at once. */
export type WriteMode = 'off' | 'ask' | 'allow';

/**
 * How a write under `scope` runs in one mailbox. A team inbox is shared work:
 * only its owner may let a client change it unattended, and never into Trash,
 * because a teammate would see mail disappear that nobody decided on.
 */
export function writeModeOf(
	scope: MailAgentWriteScope,
	client: { scopes: McpScopes; unattended: ReadonlySet<MailAgentUnattendedScope> },
	mailbox: { isTeamInbox: boolean; isOwner: boolean },
	isUnattendedEnabled: boolean
): WriteMode {
	if (!client.scopes.has(scope)) return 'off';
	if (!isUnattendedEnabled || scope === 'postbox:send') return 'ask';
	if (!client.unattended.has(scope)) return 'ask';
	if (mailbox.isTeamInbox && (!mailbox.isOwner || scope === 'postbox:trash')) return 'ask';
	return 'allow';
}
