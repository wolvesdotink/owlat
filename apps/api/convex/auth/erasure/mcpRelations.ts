/**
 * Member erasure policy for the writes a member's own AI clients asked for
 * (`mcpPendingActions`, mcp/actions.ts) and made (`mcpOperations`,
 * mcp/undo.ts), spread into `DESCENDANT_RELATIONS`
 * (descendantRelations.ts). Every reference either holds goes with
 * the member, whatever it points at.
 */

import type { TableNames } from '../../_generated/dataModel';
import type { DescendantRelation } from './descendantRelations';

const MCP_ACTION = 'A write the member’s own AI client asked for; it goes with the member.';

const REFERENCES: ReadonlyArray<readonly [TableNames, string]> = [
	['mailboxes', 'mailboxId'],
	['mcpClients', 'clientId'],
	['mailDrafts', 'resultDraftId'],
	['mailDrafts', 'action.draftId'],
	['mailLabels', 'action.labelId'],
	['mailThreads', 'action.threadId'],
	['mailMessages', 'action.inReplyToMessageId'],
	['mailFolders', 'action.folderId'],
	['mailThreads', 'action.threadIds[]'],
];

const MCP_OPERATION = 'A change the member’s own AI client made; it goes with the member.';

const OPERATION_REFERENCES: ReadonlyArray<readonly [TableNames, string]> = [
	['mailboxes', 'mailboxId'],
	['mcpClients', 'clientId'],
	['mailMessages', 'changes[].messageId'],
	['mailThreads', 'changes[].threadId'],
	['mailLabels', 'changes[].labelId'],
	['mailFolders', 'changes[].before'],
	['mailFolders', 'changes[].after'],
];

function deletedWith(
	table: TableNames,
	why: string,
	references: ReadonlyArray<readonly [TableNames, string]>
): DescendantRelation[] {
	return references.map(([parent, field]) => ({ parent, table, field, action: 'delete', why }));
}

export const MCP_MEMBER_DESCENDANTS: readonly DescendantRelation[] = [
	...deletedWith('mcpPendingActions', MCP_ACTION, REFERENCES),
	...deletedWith('mcpOperations', MCP_OPERATION, OPERATION_REFERENCES),
	{
		parent: 'mcpClients',
		table: 'mailDrafts',
		field: 'createdByMcpClientId',
		action: 'retain',
		why: 'A draft in a team inbox stays with the team; the id opens nothing any more.',
	},
];
