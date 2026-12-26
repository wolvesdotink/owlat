/**
 * Hosted assistant-tool registry (PP-11).
 *
 * The assistant's tool surface is a registry of hosted *modules*, not an AI-SDK
 * `ToolSet` map literal built inline in the runner, so each module carries the
 * metadata the host enforces around it:
 *
 *   - `flag`   — an optional feature flag; when set and OFF, the host omits the
 *                tool from the assembled set (feature-off ⇒ the tool does not
 *                exist for the model). The whole assistant is gated by
 *                `ai.assistant` upstream; `searchKnowledge` also carries
 *                `ai.knowledge`, and the field is the seam
 *                plugin-contributed tool packs gate on.
 *   - `scope`  — the data-access class the tool operates in. Built-ins are read
 *                (`workspace:read`) or draft-generation (`workspace:draft`). The
 *                union deliberately has no write/send member, so a conformance
 *                test can prove no built-in mutates workspace state or sends mail.
 *   - `spend`  — the LLM spend-attribution feature tag a tool records under when
 *                it dispatches the model, or `null` when it never calls the LLM.
 *   - `scrubOutput` — whether the host injection-scrubs the tool's output before
 *                it can reach a prompt. Tool output is untrusted text; the host
 *                is the guarantee, independent of what a tool does internally.
 *
 * This module is intentionally free of `'use node'` and of any AI-SDK runtime
 * import: it holds the metadata contract and the pure host helpers (selection +
 * output scrubbing) so they unit-test as plain functions. The executable tool
 * builders and the `ctx`-bound assembler live in `./tools`.
 */

import type { LlmRootContext } from '../lib/llm/requestMeter';
import type { Tool, ToolExecuteFunction } from 'ai';
import type { ActionCtx } from '../_generated/server';
import { isPlainObject } from '@owlat/shared/utils/guards';
import type { FeatureFlagKey } from '@owlat/shared/featureFlags';
import { scrubForInjection } from './prompt';

/**
 * The data-access class of a built-in assistant tool. Read tools return existing
 * workspace data; draft tools synthesize text through a budgeted LLM dispatch.
 * There is intentionally no write or send scope: no assistant tool ever mutates
 * workspace state or sends mail (decision B1), and the conformance suite asserts
 * every built-in stays inside this union.
 *
 * Moving or copying mail into another mailbox (`mail/mailboxTransfer.ts`) has
 * no tool for that reason and one more: it changes who sees the mail (a team
 * inbox shows it to every member) and, into a connected account, uploads it to
 * the provider, so it waits for the member's own confirm in the move picker,
 * the palette or a sidebar drop.
 */
type AssistantToolScope = 'workspace:read' | 'workspace:draft';

/**
 * Spend-attribution feature tag shared by the two draft tools. Kept as one
 * constant so a module's `spend` metadata and the tag its builder records under
 * can never drift apart.
 */
export const ASSISTANT_TOOL_DRAFT_SPEND = 'assistant_tool_draft' as const;

/**
 * Who a turn's tool output is for. The personal assistant answers its owner;
 * @assistant in chat answers a whole room, which may include members outside
 * the Team Inbox, so it never counts as a reader.
 */
export interface AssistantAudience {
	/** Whether knowledge derived from Team Inbox mail may be returned. */
	readonly canReadInbox: boolean;
	/**
	 * Whose mail the turn may read: the person the personal assistant answers.
	 * Absent for a reply a whole room reads, so no one's mail is searched there.
	 */
	readonly mailReader?: { readonly userId: string; readonly organizationId: string };
}

/**
 * A hosted assistant tool: its host-enforced metadata plus a builder that closes
 * over the runner's action context to produce the AI-SDK tool. Data-only fields
 * first, executable last — the same shape as the other hosted-module registries.
 */
export interface HostedAssistantToolModule {
	readonly name: string;
	/** When set and OFF at run time, the host omits this tool. Undefined ⇒ always present. */
	readonly flag?: FeatureFlagKey;
	readonly scope: AssistantToolScope;
	/** Feature tag the tool records LLM spend under, or `null` when it never dispatches. */
	readonly spend: string | null;
	/** When true, the host injection-scrubs the tool's output before it reaches the model. */
	readonly scrubOutput: boolean;
	/**
	 * A retrieval tool (a knowledge or file search, each one a paid query
	 * embedding): it counts against the turn's retrieval allowance, which the
	 * host enforces (`maxRetrievalCalls` in `lib/llm/taskPolicy.ts`).
	 */
	readonly isRetrieval: boolean;
	/**
	 * `root` is the assistant turn's root request with the turn's call as the
	 * parent, so a tool's own model and embedding calls group under
	 * the turn in the ledger.
	 */
	build(ctx: ActionCtx, audience: AssistantAudience, root?: LlmRootContext): Tool;
}

/** Resolved feature-flag state as returned by the host's flag resolver. */
type ResolvedFlags = Readonly<Record<string, boolean>>;

/** True for an async-iterable value (a streaming tool result). */
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
	return (
		value !== null &&
		typeof value === 'object' &&
		typeof (value as Record<symbol, unknown>)[Symbol.asyncIterator] === 'function'
	);
}

/**
 * Keep only the modules whose flag is enabled (or unset). Ordering is preserved,
 * so the assembled set's iteration order matches the registry's declaration
 * order. Pure so the gate is unit-tested without a Convex context.
 */
export function selectAssistantToolModules(
	modules: readonly HostedAssistantToolModule[],
	flags: ResolvedFlags
): readonly HostedAssistantToolModule[] {
	return modules.filter((module) => !module.flag || flags[module.flag] === true);
}

/** True when any module declares a flag — i.e. the assembler must resolve flags. */
export function hasFlaggedModule(modules: readonly HostedAssistantToolModule[]): boolean {
	return modules.some((module) => module.flag !== undefined);
}

/**
 * Recursively injection-scrub every string in a tool's output. Numbers, booleans,
 * and nulls pass through untouched; each string runs through the same
 * `scrubForInjection` withholding the tool bodies already apply per field, so a
 * string that is already safe (or already withheld) is returned unchanged. This
 * is the host's blanket guarantee that untrusted tool text — from any tool,
 * including future plugin tools that forget to scrub — cannot smuggle
 * instructions into the model.
 *
 * Recursion is confined to arrays and *plain* objects; a non-plain value (a
 * `Date`, a class instance) is passed through unchanged rather than flattened to
 * `{}` by `Object.entries`. The scrub is a caution over string content, not a
 * serializer — it must never destroy a value it does not understand.
 */
export function scrubToolOutput(value: unknown): unknown {
	if (typeof value === 'string') return scrubForInjection(value);
	if (Array.isArray(value)) return value.map(scrubToolOutput);
	// Only plain objects are recursed into: `Object.entries` on a Date or Map
	// would flatten it to `{}` and discard the value.
	if (isPlainObject(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [key, scrubToolOutput(entry)])
		);
	}
	return value;
}

/** Scrub every chunk of a streaming tool result, preserving iteration semantics. */
async function* scrubAsyncIterable(
	source: AsyncIterable<unknown>
): AsyncGenerator<unknown, void, unknown> {
	for await (const chunk of source) {
		yield scrubToolOutput(chunk);
	}
}

/**
 * Wrap a built tool so the host scrubs its output. The wrapper preserves the
 * tool's description and input schema and only interposes on `execute`; a tool
 * with no `execute` (none of the built-ins) is returned unchanged.
 *
 * The AI-SDK `execute` contract lets a tool return an `AsyncIterable` of
 * preliminary/final outputs (streaming), a `PromiseLike<OUTPUT>`, or a plain
 * `OUTPUT`. The SDK decides which by testing `isAsyncIterable` on the *synchronous*
 * return of `execute`, so this wrapper must not swallow a streaming result into a
 * single awaited value: it mirrors the SDK's own dispatch. A streaming result is
 * re-wrapped as a scrubbing async generator (still async-iterable, chunks scrubbed
 * as they flow); a promise resolves and the value is scrubbed; a synchronous value
 * is scrubbed inline. Rejections propagate untouched — the host never swallows,
 * rewraps, or scrubs an error, only a fulfilled output.
 */
export function withHostScrub(built: Tool): Tool {
	const original = built.execute;
	if (typeof original !== 'function') return built;
	const execute: ToolExecuteFunction<unknown, unknown, unknown> = (input, options) => {
		const result = original(input, options);
		if (isAsyncIterable(result)) return scrubAsyncIterable(result);
		return Promise.resolve(result).then(scrubToolOutput);
	};
	return { ...built, execute } as Tool;
}

/** How many more retrieval calls a turn may make: one shared count across its tools. */
export interface RetrievalAllowance {
	remaining: number;
}

/** What the model reads when the turn's retrieval allowance is spent. */
export const RETRIEVAL_LIMIT_MESSAGE =
	'The search limit for this answer is reached. Answer from the results you already have.';

/**
 * Wrap a retrieval tool so the host counts its calls against the turn's
 * allowance. A call past it rejects before the tool runs,
 * so no search and no query embedding happen; the SDK hands the error to the
 * model as the tool's result, and the turn goes on. The count is taken when
 * the call starts, so parallel calls in one round cannot overshoot it.
 */
export function withRetrievalAllowance(built: Tool, allowance: RetrievalAllowance): Tool {
	const original = built.execute;
	if (typeof original !== 'function') return built;
	const execute: ToolExecuteFunction<unknown, unknown, unknown> = (input, options) => {
		if (allowance.remaining <= 0) return Promise.reject(new Error(RETRIEVAL_LIMIT_MESSAGE));
		allowance.remaining -= 1;
		return original(input, options);
	};
	return { ...built, execute } as Tool;
}
