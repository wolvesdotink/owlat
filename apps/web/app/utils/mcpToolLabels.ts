/**
 * What an AI client's tools are called in the app: in its activity and among
 * the changes that can be undone.
 */
import type { api } from '@owlat/api';
import type { FunctionReturnType } from 'convex/server';

type McpToolName = FunctionReturnType<typeof api.mcp.activity.list>[number]['tool'];

const KEY = 'components.preferences.mcpClientActivity.tools';

export const MCP_TOOL_LABEL_KEYS = {
	list_mailboxes: `${KEY}.listMailboxes`,
	list_folders: `${KEY}.listFolders`,
	list_labels: `${KEY}.listLabels`,
	list_threads: `${KEY}.listThreads`,
	search_mail: `${KEY}.searchMail`,
	read_thread: `${KEY}.readThread`,
	list_drafts: `${KEY}.listDrafts`,
	read_draft: `${KEY}.readDraft`,
	list_pending_actions: `${KEY}.listPendingActions`,
	get_action_status: `${KEY}.getActionStatus`,
	mark_threads: `${KEY}.markThreads`,
	star_threads: `${KEY}.starThreads`,
	archive_threads: `${KEY}.archiveThreads`,
	unarchive_threads: `${KEY}.unarchiveThreads`,
	move_threads: `${KEY}.moveThreads`,
	label_threads: `${KEY}.labelThreads`,
	snooze_threads: `${KEY}.snoozeThreads`,
	unsnooze_threads: `${KEY}.unsnoozeThreads`,
	pin_threads: `${KEY}.pinThreads`,
	mute_threads: `${KEY}.muteThreads`,
	trash_threads: `${KEY}.trashThreads`,
	restore_threads: `${KEY}.restoreThreads`,
	report_spam: `${KEY}.reportSpam`,
	not_spam: `${KEY}.notSpam`,
	create_folder: `${KEY}.createFolder`,
	create_label: `${KEY}.createLabel`,
	create_draft: `${KEY}.createDraft`,
	update_draft: `${KEY}.updateDraft`,
	discard_draft: `${KEY}.discardDraft`,
	send_draft: `${KEY}.sendDraft`,
} as const satisfies Record<McpToolName, string>;
