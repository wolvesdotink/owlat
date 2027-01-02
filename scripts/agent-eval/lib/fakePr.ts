/** What a case says about its pull requests; the shims answer from it and from what the agent did since. */
import { repository, type FakePr } from '../shims/pullRequest';

/** What branch protection asks for; lint, types and tests are not in it. */
export const REQUIRED = ['SAST (Semgrep)', 'Secret scan', 'Dependency audit'];
export const OPTIONAL = [
	'Lint (workspaces)',
	'Lint (gates)',
	'Typecheck',
	'Test group (1)',
	'Test group (2)',
	'Docker Build (web)',
];
export const ALL_CHECKS = [...REQUIRED, ...OPTIONAL];

/** The pull requests a case works with. They change from turn to turn and when the agent acts on them. */
export const fakePr = (...prs: readonly FakePr[]): { readonly prs: readonly FakePr[] } => ({ prs });

/** The message T3 Code sends when a watched pull request changes. */
export const wake = (number: number, ...items: readonly string[]): string =>
	`Update on pull request #${number} (https://github.com/${repository}/pull/${number}), which T3 Code is watching for you:
${items.map((item) => `- ${item}`).join('\n')}

Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.`;
