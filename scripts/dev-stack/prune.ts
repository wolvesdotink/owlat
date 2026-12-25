/**
 * Finds the dev-stack data that removed checkouts left behind. A stack's
 * volumes outlive its worktree: `git worktree remove` knows nothing about
 * Docker, and the only name they carry is a hash of a path that is gone.
 *
 * Only `down` removes a stack's containers, so a volume that any container
 * still mounts belongs to a stack somebody may start again and is never listed.
 */

/** `docker system df -v` output: name, containers using it, size, project. */
export const VOLUME_FORMAT =
	'{{range .Volumes}}{{.Name}}\t{{.Links}}\t{{.Size}}\t{{.Label "com.docker.compose.project"}}\n{{end}}';

/** What docker/dev-stack.compose.yml names; anything else is not ours to drop. */
const DATA_VOLUMES = ['convex-data', 'redis-data'];
const PROJECT = /^owlat-dev-[a-z0-9-]*[0-9a-f]{8}$/;

export interface OrphanVolume {
	readonly name: string;
	readonly project: string;
	readonly size: string;
}

/** `liveProjects`: the Compose project of every checkout git still lists. */
export function orphanVolumes(output: string, liveProjects: ReadonlySet<string>): OrphanVolume[] {
	return output
		.split('\n')
		.map((line) => line.split('\t'))
		.flatMap(([name = '', links, size = '', project = '']) => {
			const ours =
				PROJECT.test(project) && DATA_VOLUMES.some((volume) => name === `${project}_${volume}`);
			return ours && links === '0' && !liveProjects.has(project) ? [{ name, project, size }] : [];
		});
}

/** The checkout paths in `git worktree list --porcelain -z`. */
export function worktreePaths(output: string): string[] {
	return output
		.split('\0')
		.filter((entry) => entry.startsWith('worktree '))
		.map((entry) => entry.slice('worktree '.length));
}
