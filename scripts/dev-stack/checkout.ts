/**
 * One checkout's stack as every script that touches it resolves it: its ports,
 * its files, and the `docker compose` arguments that address its containers.
 * Shared by `scripts/dev-stack.ts` and the E2E suite runner
 * (`apps/web/e2e/run-suite.ts`), so both mean the same backend.
 */

import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDevStackConfig, type DevStackConfig } from './config';
import { devStackPaths, type DevStackPaths } from './state';

export interface CheckoutStack {
	readonly config: DevStackConfig;
	readonly paths: DevStackPaths;
}

/** Throws a `DevStackConfigError` on a bad `OWLAT_PORT_OFFSET`. */
export function resolveCheckoutStack(root: string, env: NodeJS.ProcessEnv): CheckoutStack {
	const realRoot = realpathSync(root);
	return {
		config: resolveDevStackConfig({
			explicit: env['OWLAT_PORT_OFFSET'],
			root: realRoot,
			// `git worktree add` leaves a `.git` file, a clone has a directory.
			linkedWorktree:
				lstatSync(join(realRoot, '.git'), { throwIfNoEntry: false })?.isFile() ?? false,
		}),
		paths: devStackPaths(realRoot),
	};
}

/** `docker` arguments for a Compose command on this checkout's project. */
export function composeArgs({ config, paths }: CheckoutStack, ...args: string[]): string[] {
	return [
		'compose',
		'--project-name',
		config.project,
		'--file',
		paths.composeFile,
		'--env-file',
		paths.composeEnv,
		...args,
	];
}
