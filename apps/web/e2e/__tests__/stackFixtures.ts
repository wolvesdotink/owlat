import { mkdirSync, writeFileSync } from 'node:fs';
import { devStackPaths } from '../../../../scripts/dev-stack/state';

/** Writes the files a dev stack of the checkout `root` leaves behind. */
export function writeStack(
	root: string,
	secrets: Record<string, string> | string,
	adminKey?: string
): void {
	const paths = devStackPaths(root);
	mkdirSync(paths.stageApi, { recursive: true });
	writeFileSync(paths.secretsFile, typeof secrets === 'string' ? secrets : JSON.stringify(secrets));
	if (adminKey) writeFileSync(paths.stageEnv, `CONVEX_SELF_HOSTED_ADMIN_KEY=${adminKey}\n`);
}
