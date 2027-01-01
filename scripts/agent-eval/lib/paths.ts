import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const EVAL_DIR = join(ROOT, 'scripts/agent-eval');
/** Base clone, profiles and runs. Outside the repository: profiles hold personal instructions. */
export const CACHE =
	process.env['OWLAT_AGENT_EVAL_DIR'] ?? join(homedir(), '.cache/owlat-agent-eval');
export const BASE_REPO = join(CACHE, 'repo');
export const PROFILES = join(CACHE, 'profiles');
export const RUNS = join(CACHE, 'runs');
/** Where the agent finds the checkout; shaped like a T3 Code worktree. */
export const SANDBOX_REPO = join(homedir(), '.t3/worktrees/Owlat/t3-eval');
