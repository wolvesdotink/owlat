/**
 * The names of table families, apart from their definitions in `schema/`.
 *
 * The workspace write fence needs the names and sits behind every mutation
 * builder, and the server evaluates everything a module imports. A leaf: it
 * imports nothing, so no function module loads a table definition for a name.
 */

/**
 * The thread brief tables, children before parents: note reactions, the
 * correction log, plans, viewer state and activity before the items and facts
 * they point at, interpretations, their source snapshots and the brief row
 * last. The order the organization wipe deletes them in.
 */
export const THREAD_BRIEF_TABLES = [
	'noteReactions',
	'threadItemCorrections',
	'draftResponsePlans',
	'threadViewerState',
	'threadActivity',
	'threadFacts',
	'threadItems',
	'messageInterpretations',
	'interpretSources',
	'threadBriefs',
] as const;

export type ThreadBriefTable = (typeof THREAD_BRIEF_TABLES)[number];

/** The thread brief tables plus their purge jobs: what the organization wipe sweeps of them. */
export const BRIEF_WIPE_TABLES = [...THREAD_BRIEF_TABLES, 'threadPurgeJobs'] as const;
export type BriefWipeTable = (typeof BRIEF_WIPE_TABLES)[number];

/** The AI routing tables: policy, admission, embedding provenance and decision artifacts. */
export const AI_ROUTING_TABLES = [
	'decisionArtifacts',
	'senderMemory',
	'llmBatchItems',
	'llmReservations',
	'llmSpendPeriods',
	'llmSpendAggregateState',
	'shadowQuotaEntries',
	'shadowQuotaDays',
	'knowledgeExtractionProgress',
	'aiRoutingPolicy',
	'embeddingReembedJobs',
	'embeddingAttestations',
	'embeddingCoverage',
	'embeddingSpaces',
] as const;

export type AiRoutingTable = (typeof AI_ROUTING_TABLES)[number];

/**
 * Read on arrival: the arrival tables, children before parents.
 * The order the organization wipe deletes them in, and the list the tenant
 * registry, the wipe union and the coverage tests spread.
 */
export const MAIL_ARRIVAL_TABLES = [
	'mailDraftOfferUsage',
	'mailArrivalOperationChanges',
	'mailDelayedActions',
	'mailDigests',
	'mailRuleDrafts',
	'mailArrivalRecords',
	'mailSenderProfiles',
	'mailArrivalOperations',
] as const;

export type MailArrivalTable = (typeof MAIL_ARRIVAL_TABLES)[number];

/** Wiped with the workspace and with the member: what hangs off a client, then the clients. */
export const MCP_TABLES = [
	'mcpPendingActions',
	'mcpOperations',
	'mcpClientActivity',
	'mcpClients',
] as const;
export type McpTable = (typeof MCP_TABLES)[number];

/** Both marketing notification tables, in the order the organization wipe deletes them. */
export const MARKETING_NOTIFICATION_TABLES = [
	'marketingNotices',
	'marketingNotificationSettings',
] as const;

export type MarketingNotificationTable = (typeof MARKETING_NOTIFICATION_TABLES)[number];
