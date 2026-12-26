'use node';

/**
 * The AI assistant's tool surface (decision B1: read + draft, no writes).
 *
 * The built-in tools are declared as hosted modules in {@link TOOL_MODULES} —
 * each pairs the AI-SDK tool with the metadata the host enforces (flag, scope,
 * spend tag, scrub policy; see `./toolRegistry`). `buildAssistantTools(ctx, audience)`
 * assembles the AI-SDK `ToolSet` the conversation runner passes to
 * `runLlmStream`: it flag-gates membership, then wraps each tool so the host
 * injection-scrubs its output before it can reach a prompt.
 *
 * Every built-in tool:
 *   - reaches the workspace through INTERNAL functions (the runner is a scheduled
 *     action with no user identity), and reads ORG-WIDE — the trusted-member
 *     scope (decision G4 / the single-org model).
 *   - scrubs retrieved text for prompt-injection before returning it to the
 *     model (decision B3), since files/contacts/knowledge are untrusted data.
 *     The host re-scrubs the whole output as a blanket guarantee on top of this.
 *   - is read-only OR returns generated text the user applies themselves; no
 *     tool ever mutates workspace state or sends mail — the scope union in
 *     `./toolRegistry` has no write/send member.
 *
 * 'use node' because the draft tools call the streaming/text LLM seam, and this
 * module is only ever imported by the Node runner.
 */

import { tool, type Tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { ActionCtx } from '../_generated/server';
import { internal } from '../_generated/api';
import { runLlmText } from '../lib/llm/dispatch';
import { resolveLanguageModelForUserText } from '../lib/llmProvider';
import { meterLlmCall } from '../analytics/meteredSpend';
import type { LlmRootContext } from '../lib/llm/requestMeter';
import { scrubForInjection, clampText } from './prompt';
import { ASK_MAILBOX_SPEND, answerFromMail } from '../mail/ai/askMailbox';
import { buildGetTransactionalSends } from './transactionalSendsTool';
import {
	ASSISTANT_TOOL_DRAFT_SPEND,
	hasFlaggedModule,
	selectAssistantToolModules,
	withHostScrub,
	withRetrievalAllowance,
	type AssistantAudience,
	type HostedAssistantToolModule,
} from './toolRegistry';

const clampInt = (n: number | undefined, min: number, max: number, dflt: number) =>
	Math.max(min, Math.min(n ?? dflt, max));

const MAX_KNOWLEDGE_CONTENT = 1200;
const MAX_FILE_EXCERPT = 1000;
const MAX_RELATED_TITLE = 200;

function buildSearchKnowledge(
	ctx: ActionCtx,
	audience: AssistantAudience,
	root?: LlmRootContext
): Tool {
	return tool({
		description:
			'Search the workspace knowledge graph (facts, decisions, and preferences extracted from the team’s conversations and files) for information relevant to a question. Use this first for anything about what the team or its contacts know, decided, or prefer.',
		inputSchema: z.object({
			query: z.string().describe('A natural-language search query.'),
			limit: z.number().int().min(1).max(10).optional().describe('Max results (default 6).'),
		}),
		execute: async ({ query, limit }) => {
			// Graph-augmented (seed-then-expand) when ai.knowledge.graphRetrieval
			// is on. org-wide is the allowed scope-gate skip (the trusted-member
			// path); the flag is the KILL SWITCH so off ⇒ flat, no relatedTo.
			const graphRetrieval = await ctx.runQuery(
				internal.knowledge.graphTraversal.isGraphRetrievalEnabled,
				{}
			);
			const entries = await ctx.runAction(internal.knowledge.retrieval.semanticSearch, {
				queryText: query,
				limit: clampInt(limit, 1, 10, 6),
				scopeToContact: 'org-wide',
				// Knowledge learned from Team Inbox mail only for a reader.
				includeInboxDerived: audience.canReadInbox,
				expandGraph: graphRetrieval,
				...(root ? { root } : {}),
			});
			return {
				results: entries.map((e) => ({
					title: scrubForInjection(e.title),
					type: e.entryType,
					confidence: e.confidence,
					// A superseded fact is surfaced but flagged so the model
					// doesn't rely on it over the newer one.
					stale: e._stale ?? false,
					content: scrubForInjection(clampText(e.content, MAX_KNOWLEDGE_CONTENT)),
					// Typed relationships to other entries. otherTitle is UNTRUSTED
					// retrieved text — scrub + clamp every one.
					relatedTo: (e._via ?? []).map((via) => ({
						relation: via.relation,
						title: scrubForInjection(clampText(via.otherTitle, MAX_RELATED_TITLE)),
					})),
				})),
			};
		},
	});
}

function buildSearchFiles(
	ctx: ActionCtx,
	audience: AssistantAudience,
	root?: LlmRootContext
): Tool {
	return tool({
		description:
			'Semantic search over files uploaded to the workspace (PDFs, documents, notes). Returns the most relevant files with a short excerpt. Use when the answer is likely in an uploaded document.',
		inputSchema: z.object({
			query: z.string().describe('A natural-language search query.'),
			limit: z.number().int().min(1).max(8).optional().describe('Max results (default 5).'),
		}),
		execute: async ({ query, limit }) => {
			const files = await ctx.runAction(internal.files.processing.semanticSearch, {
				queryText: query,
				limit: clampInt(limit, 1, 8, 5),
				scopeToContact: 'org-wide',
				// Files captured from inbound mail keep their mailbox's permission;
				// only a shared-inbox reader may open every mailbox.
				mailCaptures: audience.canReadInbox ? 'all' : 'none',
				...(root ? { root } : {}),
			});
			return {
				results: files.map((f) => ({
					filename: scrubForInjection(f.filename),
					title: scrubForInjection(f.title ?? ''),
					summary: scrubForInjection(f.summary ?? ''),
					excerpt: scrubForInjection(clampText(f.extractedText ?? '', MAX_FILE_EXCERPT)),
				})),
			};
		},
	});
}

/** What the model reads when the turn has no mail of its own to search. */
const NO_MAIL_READER_NOTE = 'Mail is not searched in a conversation other people can read.';

function buildAskMailbox(ctx: ActionCtx, audience: AssistantAudience, root?: LlmRootContext): Tool {
	return tool({
		description:
			"Answer a question from the user's own email: their personal mailboxes and the team inboxes they belong to. Returns a short answer citing the messages it used. Use for questions whose answer is likely in a message they received or sent, such as a booking, a date someone gave, or what a person said.",
		inputSchema: z.object({
			question: z.string().describe('The question, in the words the user would search with.'),
		}),
		execute: async ({ question }, { abortSignal }) => {
			// The reader comes from the turn, never from the model's input.
			const reader = audience.mailReader;
			if (!reader) return { answer: '', citations: [], note: NO_MAIL_READER_NOTE };
			const trimmed = clampText(question.trim(), 2000);
			const found = await ctx.runQuery(internal.mail.ai.askMailboxSearch.searchForReader, {
				question: trimmed,
				userId: reader.userId,
				organizationId: reader.organizationId,
				// A mail reader is set only on the user's own turn, where their team
				// inboxes are theirs to ask about; the search admits a team inbox only
				// through its membership rows, which is the Postbox read rule. The Team
				// Inbox role (`canReadInbox`) governs a different feature.
				includeTeamInboxes: true,
			});
			const result = await answerFromMail(ctx, {
				question: trimmed,
				found,
				...(root ? { root } : {}),
				...(abortSignal ? { abortSignal } : {}),
			});
			return {
				answer: result.answer,
				citations: result.citations.map((citation) => ({
					index: citation.index,
					subject: citation.subject,
					from: citation.from,
					date: new Date(citation.date).toISOString(),
				})),
				// Headers and snippets only: the answer may miss what a body says.
				answeredFromHeadersOnly: !result.bodySearchUsed,
				isComplete: !result.isTruncated,
				...(found.sources.length === 0 ? { note: 'No message matched the question.' } : {}),
			};
		},
	});
}

function buildSearchEverything(ctx: ActionCtx): Tool {
	return tool({
		description:
			'Full-text search across contacts, email templates, transactional emails, and campaigns by name/subject. Use to locate a specific record (e.g. "find the contact Jane Doe" or "the welcome campaign").',
		inputSchema: z.object({
			query: z.string().describe('Name, email, subject, or keyword to look up.'),
			limit: z
				.number()
				.int()
				.min(1)
				.max(15)
				.optional()
				.describe('Max results per category (default 5).'),
		}),
		execute: async ({ query, limit }) => {
			const r = await ctx.runQuery(internal.search.global.searchInternal, {
				query,
				limit: clampInt(limit, 1, 15, 5),
			});
			const scrub = (arr: Array<{ title: string; subtitle: string; url: string }>) =>
				arr.map((x) => ({
					title: scrubForInjection(x.title),
					subtitle: scrubForInjection(x.subtitle),
					url: x.url,
				}));
			return {
				contacts: scrub(r.contacts),
				emails: scrub(r.emails),
				campaigns: scrub(r.campaigns),
			};
		},
	});
}

function buildGetCampaignStats(ctx: ActionCtx): Tool {
	return tool({
		description:
			"Look up performance stats for marketing campaigns matching a name/subject query, or, called without `campaign`, for the latest campaigns (any still sending first, then the most recently sent): use that for questions about the last, latest or most recent campaign. Returns sends, deliveries, opens, clicks, bounces, unsubscribes, and open/click rates. `sendHold` is set when the campaign's mail is held: `held` means the workspace's sending is suspended, and the campaign waits and resumes once sending is restored, with the reason recorded for the suspension and `lift` (how the suspension lifts, as getDeliveryHealth describes it), `paused` means the campaign waits for someone to resume it on its report page or it ends after `holdDays` days: with `reason` `manual` a person paused it, otherwise it paused itself because `count` of the `sent` mails drew complaints or were refused as bad addresses, `cancelled` means a person cancelled the rest of a paused campaign for good, so `notSent.count` people never get it (at least that many while `notSent.isComplete` is false) and that is no failure, `stopped` means the remaining recipients were not mailed: with `cause` `suspended` or `paused` the hold outlasted the delivery deadline, with `cause` `audience` the campaign's topic or segment was deleted or has a filter that no longer works, `waiting` means mail waits for the delivery `provider` since `since` and goes out by itself: with `reason` `quota` the account's sending quota there is used up, with `rate` it takes mail more slowly than Owlat sends it, with `unavailable` it answers with a temporary error or not at all, with `paused` the provider has paused sending for the account, `warming` means mail waits at Owlat's own mail server, which is still warming up, and goes out by itself: with `reason` `pace` the server spreads it over the day, with `day_used` what campaigns may send today is used up and the rest goes out from midnight UTC.",
		inputSchema: z.object({
			campaign: z
				.string()
				.optional()
				.describe('Campaign name, subject, or keyword. Leave it out for the latest campaigns.'),
		}),
		execute: async ({ campaign }) => {
			const r = await ctx.runQuery(internal.assistant.insights.campaignStats, {
				query: campaign,
			});
			return {
				campaigns: r.campaigns.map((c) => ({
					...c,
					name: scrubForInjection(c.name),
					subject: c.subject ? scrubForInjection(c.subject) : null,
				})),
			};
		},
	});
}

function buildGetEmailStats(ctx: ActionCtx): Tool {
	return tool({
		description:
			'Aggregate marketing email performance across all campaigns sent in the last N days (default 30): total sends, deliveries, opens, clicks, bounces, unsubscribes, and overall open/click rates.',
		inputSchema: z.object({
			days: z
				.number()
				.int()
				.min(1)
				.max(90)
				.optional()
				.describe('Window in days (default 30, max 90).'),
		}),
		execute: async ({ days }) => {
			return ctx.runQuery(internal.assistant.insights.emailStats, { days });
		},
	});
}

function buildGetDeliveryHealth(ctx: ActionCtx): Tool {
	return tool({
		description:
			"Check whether the workspace's email sending is healthy and, if not, why and how to fix it. Use it first when someone asks why mail is not arriving or not going out, why opens or deliveries dropped, or whether sending is healthy. Returns the overall level (ok, warn, error), the main reason with an explanation, the page that shows the problem (`fix.route`) and who can make the fix (`fix.who`: most fixes need a workspace admin, a suspension needs a platform admin of the instance, and missing feedback settings are set in the deployment's environment by whoever runs it), each sending domain's verification status with `recordsToFix`, the DNS records it still needs by name, type and state (`wrong`, `missing`, or `unchecked` when no check has answered; the values to publish are on the Domains page), the 30-day bounce and complaint rates against their limits, and `sendHold` with the recorded reason when sending is suspended or banned. `sendHold.lift` says how it lifts: `automatic` lifts by itself once `condition.trigger` (the 30-day bounce or complaint rate, or Gmail's spam rate for `condition.domain`) is under `condition.limitPct` (it is `condition.currentPct` now; `isClear` means it resumes at the next hourly check; `clearsAt` is when the last bad Gmail reading leaves the 30-day window), `manual_setting` means the instance waits for a platform admin even after the rates recover, `admin` means only a platform admin can lift it. `fallbackProvider` says what happens to campaign mail that the workspace's own mail server has no room for or cannot send: `none` (it waits, and a large campaign can take days while the server warms up), `ready` (the provider in `label` takes it) or `unready` (one is set up but cannot take mail yet). A workspace admin chooses it under Admin, Delivery, Provider routing; you cannot change it.",
		inputSchema: z.object({}),
		execute: async () => ctx.runQuery(internal.assistant.insights.deliveryHealth, {}),
	});
}

function buildDraftEmailReply(
	ctx: ActionCtx,
	_audience: AssistantAudience,
	root?: LlmRootContext
): Tool {
	return tool({
		description:
			'Draft a professional email reply to a contact. Returns the draft text only — it does NOT send anything. Use when the user asks you to write/compose an email to someone.',
		inputSchema: z.object({
			contact: z.string().describe('The recipient — a name or email to look up.'),
			intent: z.string().describe('What the email should say or accomplish.'),
		}),
		// The turn's signal: a Stop ends this nested call too, which keeps the
		// usage it was billed for (its rows are written either way).
		execute: async ({ contact, intent }, { abortSignal }) => {
			const found = await ctx.runQuery(internal.assistant.insights.findContact, {
				query: contact,
			});
			const recipient = found ? `${found.name ?? found.email} <${found.email}>` : contact;
			const model = await resolveLanguageModelForUserText(ctx, 'assistant.tool_draft', intent);
			const result = await meterLlmCall(
				ctx,
				{ feature: ASSISTANT_TOOL_DRAFT_SPEND, ...(root ? { root } : {}) },
				(meter) =>
					runLlmText({
						meter,
						model,
						system:
							'You draft a single professional email reply. Output ONLY the email body — no preamble, no commentary, no subject line unless explicitly asked. Keep it concise and ready for the user to review and edit.',
						prompt: `Recipient: ${recipient}\n\nWrite an email that accomplishes: ${clampText(intent, 1500)}`,
						temperature: 0.4,
						...(abortSignal ? { abortSignal } : {}),
					})
			);
			return {
				recipient,
				contactFound: !!found,
				draft: result.text.trim(),
				// Cut off at the output limit: the model is told, not handed it as finished.
				isComplete: result.isTruncated !== true,
			};
		},
	});
}

function buildDraftCampaignCopy(
	ctx: ActionCtx,
	_audience: AssistantAudience,
	root?: LlmRootContext
): Tool {
	return tool({
		description:
			'Draft marketing campaign email copy (subject line + body) from a brief. Returns the draft text only — it does NOT create or send a campaign. Use when the user asks you to write campaign or newsletter copy.',
		inputSchema: z.object({
			brief: z.string().describe('What the campaign is about, the goal, tone, key points.'),
			audience: z.string().optional().describe('Who the campaign is for (optional).'),
		}),
		execute: async ({ brief, audience }, { abortSignal }) => {
			const model = await resolveLanguageModelForUserText(ctx, 'assistant.tool_draft', brief);
			const result = await meterLlmCall(
				ctx,
				{ feature: ASSISTANT_TOOL_DRAFT_SPEND, ...(root ? { root } : {}) },
				(meter) =>
					runLlmText({
						meter,
						model,
						system:
							'You are an expert email-marketing copywriter. Draft compelling campaign email copy from the brief. Output Markdown: a "**Subject:**" line, then the email body. Keep it ready for the user to review and edit.',
						prompt: `Brief: ${clampText(brief, 2000)}${audience ? `\n\nAudience: ${clampText(audience, 500)}` : ''}`,
						temperature: 0.6,
						...(abortSignal ? { abortSignal } : {}),
					})
			);
			return { draft: result.text.trim(), isComplete: result.isTruncated !== true };
		},
	});
}

/**
 * The built-in assistant tools, in the order the assembler emits them. This is
 * the single source of truth for built-in membership and metadata; the same set
 * powers both the personal assistant and @assistant-in-chat. The assistant is
 * gated as a whole by `ai.assistant`; `searchKnowledge` is also gated by
 * `ai.knowledge`, like Quick Query, `askMailbox` by `ai`, like the rest of
 * Postbox AI, and `getTransactionalSends` by `transactional`, like the send log.
 * No built-in writes or sends.
 */
export const TOOL_MODULES: readonly HostedAssistantToolModule[] = Object.freeze([
	{
		name: 'searchKnowledge',
		// The knowledge graph is read only while `ai.knowledge` is on, as
		// Quick Query refuses it otherwise. Off: the tool is not offered at all.
		flag: 'ai.knowledge',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: true,
		build: buildSearchKnowledge,
	},
	{
		name: 'searchFiles',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: true,
		build: buildSearchFiles,
	},
	{
		name: 'askMailbox',
		// The Postbox AI flag, as the palette's Ask your mailbox is gated on.
		flag: 'ai',
		scope: 'workspace:read',
		spend: ASK_MAILBOX_SPEND,
		scrubOutput: true,
		// A mail search per call, so it shares the turn's retrieval allowance.
		isRetrieval: true,
		build: buildAskMailbox,
	},
	{
		name: 'searchEverything',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: false,
		build: buildSearchEverything,
	},
	{
		name: 'getCampaignStats',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: false,
		build: buildGetCampaignStats,
	},
	{
		name: 'getEmailStats',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: false,
		build: buildGetEmailStats,
	},
	{
		name: 'getDeliveryHealth',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: false,
		build: buildGetDeliveryHealth,
	},
	{
		name: 'getTransactionalSends',
		flag: 'transactional',
		scope: 'workspace:read',
		spend: null,
		scrubOutput: true,
		isRetrieval: false,
		build: buildGetTransactionalSends,
	},
	{
		name: 'draftEmailReply',
		scope: 'workspace:draft',
		spend: ASSISTANT_TOOL_DRAFT_SPEND,
		scrubOutput: true,
		isRetrieval: false,
		build: buildDraftEmailReply,
	},
	{
		name: 'draftCampaignCopy',
		scope: 'workspace:draft',
		spend: ASSISTANT_TOOL_DRAFT_SPEND,
		scrubOutput: true,
		isRetrieval: false,
		build: buildDraftCampaignCopy,
	},
] satisfies readonly HostedAssistantToolModule[]);

/** The per-turn limits the host enforces on the tools (the task's policy). */
export interface AssistantToolLimits {
	/** Retrieval calls the whole turn may make; `null`: no cap. */
	readonly maxRetrievalCalls: number | null;
}

/**
 * Assemble the AI-SDK tool set from the hosted registry, closing over the
 * runner's action context and the turn's audience. Flag-gates membership (a tool whose `flag` is OFF is
 * omitted — feature-off ⇒ the model never sees it), then wraps each tool so the
 * host injection-scrubs its output before it can reach a prompt. Retrieval
 * tools also share the turn's retrieval allowance (`limits`).
 *
 * When no module declares a flag (the built-in set), no flag I/O happens, so the
 * assembled set is exactly the built-ins in declaration order. `modules` is
 * injectable so the flag-gated and scrub paths are exercised in tests.
 */
export async function buildAssistantTools(
	ctx: ActionCtx,
	audience: AssistantAudience,
	modules: readonly HostedAssistantToolModule[] = TOOL_MODULES,
	root?: LlmRootContext,
	limits: AssistantToolLimits = { maxRetrievalCalls: null }
): Promise<ToolSet> {
	const flags = hasFlaggedModule(modules)
		? await ctx.runQuery(internal.workspaces.featureFlags.getResolvedFlags, {})
		: {};
	// One allowance for the whole turn, shared by every retrieval tool.
	const allowance =
		limits.maxRetrievalCalls === null ? null : { remaining: limits.maxRetrievalCalls };
	const set: ToolSet = {};
	for (const module of selectAssistantToolModules(modules, flags)) {
		const built = module.build(ctx, audience, root);
		const counted =
			module.isRetrieval && allowance ? withRetrievalAllowance(built, allowance) : built;
		set[module.name] = module.scrubOutput ? withHostScrub(counted) : counted;
	}
	return set;
}
