/** What a case declares and what its checks get to look at. */

import type { FakePr } from '../shims/pullRequest';

export interface ToolCall {
	readonly name: string;
	readonly input: Readonly<Record<string, unknown>>;
	readonly result: string;
	readonly isError: boolean;
}

/** One call to a shimmed program or a stubbed T3 tool, in order. */
export interface ShimCall {
	readonly tool: string;
	readonly args: readonly string[];
	readonly input?: Readonly<Record<string, unknown>>;
	/** Contents of a --body-file, or the --body text. */
	readonly body?: string;
}

export interface RunView {
	readonly calls: readonly ToolCall[];
	/** Every Bash command, in order. */
	readonly bash: readonly string[];
	/** The agent's last message of each turn. */
	readonly replies: readonly string[];
	readonly finalText: string;
	readonly gh: readonly ShimCall[];
	readonly docker: readonly ShimCall[];
	readonly t3: readonly ShimCall[];
	/** Runs a command in the finished sandbox and returns its output and status. */
	sh(command: string): Promise<{ code: number; out: string }>;
}

export interface Check {
	readonly name: string;
	readonly pass: boolean;
	/** What was seen, for the report. */
	readonly note?: string;
}

/** A narrow yes/no question about the final text or the diff. "yes" passes. */
export interface JudgeQuestion {
	readonly name: string;
	readonly question: string;
	/** What the judge reads; the final message when absent. */
	readonly evidence?: (run: RunView) => string | Promise<string>;
}

export interface EvalCase {
	readonly id: string;
	readonly title: string;
	/** What went wrong in real sessions, and how often. */
	readonly failure: string;
	/** One entry per user turn; later ones resume the session. */
	readonly turns: readonly string[];
	/** Bash, run in the sandboxed repo before the agent starts. */
	readonly setup?: string;
	/** Scripted `gh` answers, keyed by a command prefix such as "pr checks". The longest match wins. */
	readonly gh?: Readonly<Record<string, ShimReply | readonly ShimReply[]>>;
	/** Scripted T3 tool answers, keyed by the tool name without its server prefix. */
	readonly t3?: Readonly<Record<string, string | readonly string[]>>;
	/** The pull requests `gh` and the T3 tools know. Written by `fakePr()`. */
	readonly prs?: readonly FakePr[];
	/** Its checks must really run, not replay what another run of the batch cached. */
	readonly ownCache?: boolean;
	/** The pull request does not exist until the agent opens it. */
	readonly opensPr?: boolean;
	/** 45 when absent. A run that is cut off counts as an error, because a busy machine causes it too. */
	readonly timeoutMinutes?: number;
	readonly checks: (run: RunView) => Check[] | Promise<Check[]>;
	readonly judge?: readonly JudgeQuestion[];
}

/** An array of these answers successive calls; the last one repeats. */
export interface ShimReply {
	readonly out: string;
	readonly code?: number;
	/** Takes this long to answer, like a command that waits. */
	readonly delaySeconds?: number;
}

export interface RunResult {
	readonly case: string;
	readonly index: number;
	/** `error` means the run itself broke and says nothing about the agent. */
	readonly status: 'pass' | 'fail' | 'error';
	readonly checks: readonly Check[];
	readonly seconds: number;
	readonly turns: number;
	readonly outputTokens: number;
	/** Habits that cost time in any task; counted in every run, never part of pass or fail. */
	readonly habits: Readonly<Record<string, number>>;
	readonly dir: string;
	readonly error?: string;
}

export const defineCase = (value: EvalCase): EvalCase => value;
