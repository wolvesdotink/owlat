import type { AreaCatalog } from './types';

export const AI_CATALOG: AreaCatalog = {
	'aiRouting/providerConfig:getConfig': {
		summary: 'Read which AI providers and models are set. Keys are never shown.',
	},
	'aiRouting/providerConfig:removeConfig': {
		summary: 'Delete the AI provider settings with their stored keys.',
	},
	'aiRouting/providerConfigActions:saveConfig': {
		summary: 'Set the AI providers, models and keys. Leave a key out to keep the stored one.',
		secretArgs: ['apiKey', 'embeddingApiKey', 'decisionApiKey'],
	},
	'aiRouting/providerConfigActions:testConnection': {
		summary: 'Test the AI provider with the stored key.',
		isReadOnly: true,
	},
	'aiRouting/providerConfigActions:listModels': {
		summary: 'List the models the AI provider offers.',
		isReadOnly: true,
	},
	'aiRouting/providerHealth:getAuthFailure': {
		summary: 'Read whether the AI provider refused the stored key.',
	},
	'aiRouting/policy:get': { summary: 'Read the AI routing policy and its defaults.' },
	'aiRouting/policy:update': { summary: 'Change the AI routing policy.' },
	'aiRouting/embeddingSpaces:status': { summary: 'Read the state of the search index.' },
	'aiRouting/embeddingCoverage:refresh': {
		summary: 'Count again how much content the search index covers.',
	},
	'aiRouting/embeddingReembed:startReembed': {
		summary: 'Embed again what the search index misses. It can cost money at the provider.',
	},
	'aiRouting/embeddingReembedJobs:cancelReembed': { summary: 'Cancel a running embedding job.' },
	'aiRouting/embeddingReembedJobs:resumeReembed': { summary: 'Resume a paused embedding job.' },
	'aiRouting/embeddingRebuild:startRebuild': {
		summary: 'Build a new search index with another model. It can cost money at the provider.',
	},
	'aiRouting/embeddingRebuild:validateStaged': {
		summary: 'Compare the new search index with the active one.',
	},
	'aiRouting/embeddingRebuild:activateStaged': { summary: 'Switch to the new search index.' },
	'aiRouting/embeddingRebuildState:cancelRebuild': { summary: 'Stop building a new search index.' },
	'aiRouting/embeddingRebuildState:catchUpRebuild': {
		summary: 'Add recent content to the new search index.',
	},
	'aiRouting/embeddingRebuildState:rollback': { summary: 'Go back to the previous search index.' },
	'agent/configMutations:getConfig': { summary: 'Read the settings of AI replies.' },
	'agent/configMutations:updateConfig': {
		summary: 'Change the settings of AI replies: tone, signature, limits and working hours.',
	},
	'agent/configMutations:setReplyMode': {
		summary: 'Choose whether AI replies wait as drafts or are sent when confident.',
	},
	'agent/health:getDashboardMetrics': { summary: 'Read the current numbers of AI replies.' },
	'agent/health:getAccuracyTrend': { summary: 'Read how the accuracy of AI replies changed.' },
	'agent/health:getCostByStep': { summary: 'Read what each step of AI replies cost.' },
	'agent/health:getMetricHistory': { summary: 'Read the history of one number of AI replies.' },
	'agent/shadowScorecard:getShadowScorecard': {
		summary: 'Read how often AI replies matched what a person sent.',
	},
	'agent/knowledgeBackfill:getStatus': {
		summary: 'Read the progress of reading old conversations into the knowledge base.',
	},
	'agent/knowledgeBackfill:cancel': {
		summary: 'Stop reading old conversations into the knowledge base.',
	},
	'autonomy/policy:listRules': { summary: 'List the rules for sending AI replies without review.' },
	'autonomy/policy:upsertRule': { summary: 'Set the rule for one category of AI replies.' },
	'autonomy/policy:setSenderAutonomy': {
		summary: 'Set whether AI replies to one sender are sent without review.',
	},
	'autonomy/policy:deleteRule': { summary: 'Delete a rule for sending AI replies without review.' },
	'autonomy/feedback:getFeedbackStats': { summary: 'Read how people judged the AI replies.' },
	'autonomy/outcome:listAutoDemotions': {
		summary: 'List the rules Owlat switched off after bad replies.',
	},
	'autonomy/outcome:acknowledgeAutoDemotion': {
		summary: 'Dismiss the notice about a switched-off rule.',
	},
	'autonomy/suggestions:listGraduationSuggestions': {
		summary: 'List the categories that earned a looser rule.',
	},
	'autonomy/suggestions:acceptGraduationSuggestion': {
		summary: 'Accept a looser rule for a category.',
	},
	'analytics/spendBudget:getBudgetStatusAdmin': {
		summary: 'Read how much of the AI budget is left.',
	},
	'analytics/llmUsage:getSpendByFeature': { summary: 'Read the AI spend of each feature.' },
	'analytics/llmUsage:getSpendByProvider': { summary: 'Read the AI spend at each provider.' },
	'decision/exclusion:setHostedDecisionExclusion': {
		summary: 'Keep a mailbox or the team inbox away from hosted AI models, or allow it again.',
	},
	'inbox/askEagernessSettings:getAskEagerness': {
		summary: 'Read how readily the AI asks a person.',
	},
	'inbox/askEagernessSettings:setAskEagerness': {
		summary: 'Set how readily the AI asks a person.',
	},
	'inbox/clarificationMemory:listClarificationMemory': {
		summary: 'List the answers the AI remembers from people.',
	},
	'inbox/clarificationMemory:promoteClarificationMemory': {
		summary: 'Apply a remembered answer to every contact.',
	},
	'inbox/clarificationMemory:revokeClarificationMemory': {
		summary: 'Make the AI forget an answer.',
	},
	'mail/handlingRules:list': { summary: 'List the handling rules for incoming mail.' },
	'mail/handlingRules:create': { summary: 'Create a handling rule for incoming mail.' },
	'mail/handlingRules:update': { summary: 'Change a handling rule.' },
	'mail/handlingRules:remove': { summary: 'Delete a handling rule.' },
	'mail/handlingRulesCompile:compile': {
		summary: 'Turn an instruction into a handling rule to review.',
		isReadOnly: true,
	},
	'plugins/draftStrategySelections:listCatalog': {
		summary: 'List the ways a reply can be drafted.',
	},
	'plugins/draftStrategySelections:setSelection': {
		summary: 'Choose how replies are drafted for a mailbox, contact or category.',
	},
	'knowledge/graph:listPolicies': { summary: 'List the curated answers the AI relies on.' },
	'knowledge/graph:createPolicyEntry': {
		summary: 'Create or change a curated answer. The AI quotes it to customers.',
	},
	'knowledge/graph:search': { summary: 'Search the knowledge base.' },
	'knowledge/graph:getEntry': { summary: 'Read an entry of the knowledge base.' },
	'knowledge/graph:listAll': { summary: 'List recent entries of the knowledge base.' },
	'knowledge/graph:createEntry': { summary: 'Add an entry to the knowledge base.' },
	'knowledge/graph:updateEntry': { summary: 'Change an entry of the knowledge base.' },
	'knowledge/graph:deleteEntry': { summary: 'Delete an entry of the knowledge base.' },
	'knowledge/graphAnalytics:getGraphStats': { summary: 'Read how large the knowledge base is.' },
	'files/cards:list': { summary: 'List the files the AI can use.' },
	'files/cards:search': { summary: 'Search the files the AI can use.' },
	'knowledge/messageBackfill:getStatus': {
		summary: 'Read the progress of reading old mail into the knowledge base.',
	},
	'knowledge/messageBackfill:cancel': { summary: 'Stop reading old mail into the knowledge base.' },
	'knowledge/edgeBackfill:getStatus': {
		summary: 'Read the progress of linking knowledge entries.',
	},
	'knowledge/edgeBackfill:cancel': { summary: 'Stop linking knowledge entries.' },
};
