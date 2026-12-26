import { defineSchema } from 'convex/server';
import { storageTables } from './schema/storage';
import { mailTables } from './schema/mail';
import { webhookTables } from './schema/webhooks';
import { topicTables } from './schema/topics';
import { formTables } from './schema/forms';
import { automationTables } from './schema/automations';
import { campaignTables } from './schema/campaigns';
import { domainTables } from './schema/domains';
import { relayIdentitiesTables } from './schema/relayIdentities';
import { sendProviderStateTables } from './schema/sendProviderState';
import { dmarcReportTables } from './schema/dmarcReports';
import { contactTables } from './schema/contacts';
import { contactErasureTables } from './schema/contactErasure';
import { memberErasureTables } from './schema/memberErasure';
import { workspaceDeletionTables } from './schema/workspaceDeletion';
import { authTables } from './schema/auth';
import { instanceTables } from './schema/instance';
import { instanceHotRowTables } from './schema/instanceHotRows';
import { templateTables } from './schema/templates';
import { alignmentTables } from './schema/alignment';
import { sendAssignmentTables } from './schema/sendAssignments';
import { sendingHoldAlertTables } from './schema/sendingHoldAlerts';
import { sendCompletionFailureTables } from './schema/sendCompletionFailures';
import { lostSendSweepTables } from './schema/lostSendSweep';
import { derivedFieldTables } from './schema/derivedFields';
import { smtpResponseCategoryTables } from './schema/smtpResponseCategories';
import { transportOutcomeTables } from './schema/transportOutcomes';
import { deliveryTables } from './schema/delivery';
import { seedPlacementTables } from './schema/seedPlacement';
import { inboxTables } from './schema/inbox';
import { inboxCollaborationTables } from './schema/inboxCollaboration';
import { inboxFollowUpTables } from './schema/inboxFollowUps';
import { inboxSlaTables } from './schema/inboxSla';
import { inboxAutoCloseTables } from './schema/inboxAutoClose';
import { autonomyTables } from './schema/autonomy';
import { askEagernessTables } from './schema/askEagerness';
import { knowledgeTables } from './schema/knowledge';
import { messagingTables } from './schema/messaging';
import { dashboardTables } from './schema/dashboard';
import { integrationTables } from './schema/integrations';
import { codeWorkTables } from './schema/codeWork';
import { mcpTables } from './schema/mcp';
import { chatTables } from './schema/chat';
import { assistantTables } from './schema/assistant';
import { draftStreamTables } from './schema/draftStream';
import { answerAskTables } from './schema/answerAsk';
import { e2eeTables } from './schema/e2ee';
import { pluginTables } from './schema/plugins';
import { postmasterTables } from './schema/postmaster';
import { sndsTables } from './schema/snds';
import { todayTables } from './schema/today';
import { counterTables } from './schema/counters';
import { answerCatchUpTables } from './schema/answerCatchUp';
import { migrationRunTables } from './schema/migrationRuns';
import { bookingTables } from './schema/booking';
import { pushSubscriptionTables } from './schema/pushSubscriptions';
import { marketingNotificationTables } from './schema/marketingNotifications';
import { emailCoeditingTables } from './schema/emailCoediting';
import { imapServerTables } from './schema/imapServers';
import { workerServerTables } from './schema/workerServers';
import { threadBriefTables } from './schema/threadBrief';
import { interpretBackfillTables } from './schema/interpretBackfill';
import { threadPurgeJobTables } from './schema/threadPurgeJobs';
import { aiRoutingTables } from './schema/aiRouting';
import { embeddingSpaceTables } from './schema/embeddingSpaces';
import { apiRequestReceiptTables } from './schema/apiRequestReceipts';
import { emailGenerationReceiptTables } from './schema/emailGenerationReceipts';

// Note: Team invites are now handled by BetterAuth organization plugin's invitation table

export default defineSchema({
	...storageTables,
	...mailTables,
	...webhookTables,
	...topicTables,
	...formTables,
	...automationTables,
	...campaignTables,
	...domainTables,
	...relayIdentitiesTables,
	...sendProviderStateTables,
	...dmarcReportTables,
	...contactTables,
	...contactErasureTables,
	...workspaceDeletionTables,
	...authTables,
	...memberErasureTables,
	...instanceTables,
	...instanceHotRowTables,
	...templateTables,
	...deliveryTables,
	...seedPlacementTables,
	...alignmentTables,
	...sendAssignmentTables,
	...sendingHoldAlertTables,
	...sendCompletionFailureTables,
	...lostSendSweepTables,
	...derivedFieldTables,
	...smtpResponseCategoryTables,
	...transportOutcomeTables,
	...inboxTables,
	...inboxCollaborationTables,
	...inboxFollowUpTables,
	...inboxSlaTables,
	...inboxAutoCloseTables,
	...autonomyTables,
	...askEagernessTables,
	...knowledgeTables,
	...messagingTables,
	...dashboardTables,
	...integrationTables,
	...codeWorkTables,
	...chatTables,
	...assistantTables,
	...draftStreamTables,
	...answerAskTables,
	...e2eeTables,
	...pluginTables,
	...postmasterTables,
	...sndsTables,
	...todayTables,
	...counterTables,
	...answerCatchUpTables,
	...migrationRunTables,
	...bookingTables,
	...pushSubscriptionTables,
	...marketingNotificationTables,
	...emailCoeditingTables,
	...imapServerTables,
	...workerServerTables,
	...threadBriefTables,
	...interpretBackfillTables,
	...threadPurgeJobTables,
	...aiRoutingTables,
	...embeddingSpaceTables,
	...apiRequestReceiptTables,
	...emailGenerationReceiptTables,
	...mcpTables,
});
