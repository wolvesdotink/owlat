/**
 * PREVIOUS-RELEASE ENTRY POINTS — kept for one release because the previous
 * release reaches them by path during the deploy window: its actions still
 * running when the new functions go live, and scheduler jobs it queued before
 * the deploy (`CONVENTIONS.md`, "Old clients and workers against new
 * functions"). Nothing in this release calls them, which is the point. Each
 * line names why it stays; the next release deletes the entry and its line.
 * `check-entry-wiring.ts` holds it exact in both directions, like its
 * UNREACHED_ENTRIES ledger (`entryWiringUnreached.ts`). Kept in its own file so the release that
 * deletes these entries edits data, not the walk.
 */
export const PREVIOUS_RELEASE_ENTRIES: Readonly<Record<string, string>> = {
	'campaigns/sendQueries.ts#storeContentScanResult': 'old campaign send preparations mid-run',
	'campaigns/archiveQueries.ts#setArchiveSnapshot': 'old campaign send preparations mid-run',
	'emailTemplates/versions.ts#captureForSend': 'old campaign send preparations mid-run',
	// A send-walker page now commits once (campaigns/walkerCommit.ts).
	'delivery/sends.ts#createBatch': 'old campaign send-walker hops mid-page',
	'campaigns/sendQueries.ts#incrementDailySendCountInternal':
		'old campaign send-walker hops mid-page',
	'campaigns/sendJob.ts#advanceSendJob': 'old campaign send-walker hops mid-page',
	// A walk parks and retries in one commit each (`parkSendWalk`, `retryHopLater`).
	'campaigns/sendJob.ts#recordSendPlanDay': 'old campaign send-walker hops mid-page',
	'campaigns/sendJob.ts#touchSendJob': 'old campaign send-walker hops mid-page',
	// The A/B winner phase now commits once (campaigns/walkerCommit.ts).
	'campaigns/sendQueries.ts#freezeCampaignAudience': 'old A/B winner phases mid-run',
	// The test sends now commit once (campaigns/testSendCommit.ts).
	'campaigns/senders.ts#seedDefaultSender': 'old test sends mid-run',
	'campaigns/senders.ts#checkSenderAllowed': 'old test sends mid-run',
	'delivery/enqueueTestSend.ts#enqueueTestSend': 'old test sends mid-run',
	'campaigns/sendJob.ts#createSendJob':
		'old campaign send preparations and A/B winner phases mid-run',
	// The delivery actions below now commit once; remove after release 0.6.17.
	'delivery/alignmentPreflight.ts#recordAlignmentResult': 'old alignment sweeps mid-run',
	'delivery/warmingSync.ts#upsertWarmingState': 'old warming syncs mid-run',
	'delivery/deliverabilityRouting.ts#applySnapshot': 'old warming syncs mid-run',
	// The archive import runner now commits a pass with mail/archiveImport.ts `commitPass`.
	'mail/archiveImport.ts#recordProgress': 'old archive import passes mid-run',
	// The indexing sweep now commits a chunk with mail/migrationIndexingCommit.ts `commitIndexChunk`.
	'mail/migrationIndexing.ts#patchIndexProgress': 'old mailbox indexing chunks mid-run',
	'mail/migrationIndexing.ts#finalizeMigration': 'old mailbox indexing chunks mid-run',
	// The message backfill now commits a chunk with knowledge/messageBackfillChunk.ts `commitChunk`.
	'knowledge/messageBackfill.ts#patchProgress': 'old message backfill chunks mid-run',
	'knowledge/messageBackfill.ts#finalizeJob': 'old message backfill chunks mid-run',
	// The re-embed actions now commit through aiRouting/embeddingReembedCommit.ts.
	'aiRouting/embeddingReembedJobs.ts#startLocalReembed': 'old re-embed kickoffs mid-run',
	'aiRouting/embeddingReembedJobs.ts#reembedCommit': 'old re-embed batches mid-run',
	'aiRouting/embeddingReembedJobs.ts#startReembedJob': 'old admin re-embed starts mid-run',
	'aiRouting/embeddingSpaces.ts#ensureConfigured': 'old re-embed kickoffs and admin starts mid-run',
	// The expected-attachment copy now lands in one commit (`bindCopy`).
	'mail/draftExpectedAttachments.ts#stageCopy': 'old draft attachment fulfils mid-copy',
	'mail/draftExpectedAttachments.ts#bindExpected': 'old draft attachment fulfils mid-copy',
	'mail/draftExpectedAttachments.ts#dropCopy': 'old draft attachment fulfils mid-copy',
	// Answer mode's start and answer now commit through mail/ai/composeDraftCommit.ts.
	'mail/ai/composeDraftStore.ts#replaceSession': 'old Answer mode starts mid-run',
	'mail/ai/composeDraftStore.ts#captureSessionAnswers': 'old Answer mode answers mid-run',
	'mail/ai/composeDraftStore.ts#setDraftFollowUp': 'old Answer mode starts and answers mid-run',
	// The agent walker now holds for budget inside agent/walkerCommit.ts `beginStep`,
	// `commitStep` and `commitResumeDraft`.
	'aiRouting/teamBudgetHold.ts#holdIfOverBudget':
		'old agent walker steps and draft resumes mid-run',
	// The batch poller now settles an item with aiRouting/batchItems.ts `settleItem`.
	'aiRouting/batchItems.ts#postponePoll': 'old batch polls mid-run',
	'aiRouting/batchItems.ts#completeItem': 'old batch polls mid-run',
	'aiRouting/batchItems.ts#failItem': 'old batch polls mid-run',
	'aiRouting/batchItems.ts#abandonItem': 'old batch polls mid-run',
	// A walker step module now returns its outputs and agent/walkerCommit.ts
	// `commitStep` applies them (agent/stepWrites.ts). Remove after release N+1.
	'inbox/stepOutputs.ts#recordContextTier': 'old agent walker steps mid-run',
	'inbox/stepOutputs.ts#recordAgentDecision': 'old agent walker steps mid-run',
	'inbox/stepOutputs.ts#recordDraftOutput': 'old agent walker steps mid-run',
	'inbox/stepOutputs.ts#recordSecurityScan': 'old agent walker steps mid-run',
	'agent/shadowScorecard.ts#recordShadowDecision': 'old agent walker steps mid-run',
	'mail/interpret/planGate.ts#recordShadow': 'old agent walker steps mid-run',
	// The plugin relay identity call now commits once through
	// domains/pluginRelayMutations.ts `commitIdentityCall` / `commitDeniedCall`.
	'domains/pluginRelayMutations.ts#recordCheck': 'old plugin relay identity calls mid-run',
	'domains/pluginRelayMutations.ts#recordCheckFailure': 'old plugin relay identity calls mid-run',
	'domains/pluginRelayMutations.ts#deferDeniedCheck': 'old plugin relay identity calls mid-run',
	'plugins/sendTransportDomainIdentityAuthorization.ts#authorizeIdentityCall':
		'old plugin relay identity calls mid-run',
	'plugins/sendTransportDomainIdentityAuthorization.ts#recordOutcome':
		'old plugin relay identity calls mid-run',
	// Sending-domain registration now lands its outcome and return-path repair in
	// domains/providers/registerCommit.ts `commitRegistration`.
	'domains/lifecycleReturnPath.ts#reconcileReturnPathAfterRegistration':
		'old sending-domain registrations mid-run',
	// System & updates now reads maintenance/workerRegistry.ts `getForAdmin`.
	'mail/imap/serverRegistry.ts#getForAdmin':
		'the previous IMAP servers card on System & updates, in tabs opened before the deploy',
	// push/send.deliver now plans in push/delivery.ts and holds quiet devices
	// in its commit after the pushes. Remove after release N+1.
	'push/dispatch.ts#prepareDelivery': 'old push deliveries mid-run',
	// `filterCompile.compile` now starts through startCompile, which schedules
	// the compile. Remove after release N+1.
	'mail/filterCompileStore.ts#startDraft': 'old rule compiles mid-run',
	// `/seed/admin` now writes through one commit (auth/seedAdminCommit.ts); the
	// latch claim keeps an old and a new seed from both running.
	'workspaces/settings.ts#createInternal': 'old /seed/admin requests mid-run',
	'workspaces/settings.ts#claimAdminSeedInternal': 'old /seed/admin requests mid-run',
	'workspaces/featureFlags.ts#setAllInternal': 'old /seed/admin requests mid-run',
	// An export row now stages through one commit (`stageArtifact`).
	'auth/accountExportArtifacts.ts#acquireArtifactLease': 'old account export pages mid-run',
	'auth/accountExportArtifacts.ts#registerArtifact': 'old account export pages mid-run',
	// The desktop release refresh now commits once (desktop/refreshCommit.ts
	// `commitRefresh`); remove after release 0.6.17.
	'desktop/updates.ts#cacheRelease': 'old desktop release refreshes mid-run',
	'desktop/updates.ts#recordCheck': 'old desktop release refreshes mid-run',
	'desktop/updates.ts#pruneReleases': 'old desktop release refreshes mid-run',
	// All inboxes archives messages through mail/messageActions.ts `archive`, as
	// a single inbox does; the conversation archive was the digest page's.
	'mail/threadArchive.ts#archiveThreads': 'old web clients with the All inboxes digest open',
	// A Team Inbox conversation now opens a page at a time (inbox/threadPage.ts).
	'inbox/queries.ts#getThread': 'old web clients and desktop builds with a Team Inbox thread open',
	// The transactional list now carries each email's send count itself.
	'transactional/sends.ts#getCounts': 'old web clients with the transactional emails page open',
	// A tracking domain is now checked by domains/trackingDomainCheck.ts (CNAME
	// and HTTPS), and a campaign hop picks its domain by the From address.
	'domains/trackingDomains.ts#verifyTrackingDomainDns': 'old tracking-domain checks queued',
	'domains/trackingDomains.ts#markVerifiedInternal': 'old tracking-domain checks mid-run',
	'domains/trackingDomains.ts#getActiveTrackingDomain': 'old campaign send-walker hops mid-page',
	// The contact page reads its messages from channels/messages.ts only.
	'contacts/timeline.ts#getTimeline': 'old web clients and desktop builds with a contact open',
	// The hourly reputation check now applies its own decision (analytics/reputationCheck.ts).
	'analytics/sendingReputation.ts#autoEnforceReputation': 'old reputation verdicts queued',
	// The contact exports now page (`listExportPage`, `getForExport`,
	// `exportContactsPage`, `segments.listMembers`).
	'contacts/organization.ts#listForExportByOrganization':
		'old web clients and desktop builds exporting contacts',
	'auth/accountManagement.ts#exportContactsForOrganization':
		'old web clients and desktop builds exporting the contacts CSV',
	'segments/segments.ts#listMembersForExport':
		'old web clients and desktop builds exporting a segment',
};
