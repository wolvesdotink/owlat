/**
 * The free space an update needs, for the updater that refuses to start below
 * it and the doctor that warns before that happens.
 *
 * NODE-ONLY: uses `node:fs`. Exposed via the `@owlat/shared/updateDiskSpace`
 * subpath ONLY; it must never be re-exported from the `.` barrel, which has to
 * stay browser-safe.
 */

import { statfsSync } from 'node:fs';

const GIB = 1024 ** 3;

/**
 * The free space a rollout is refused below.
 *
 * A release's images come to ~4.5 GB unpacked, and the base layers they share
 * with the running release are not pulled again. The image store also keeps
 * the compressed blobs while it unpacks them, though, so the bar sits at what a
 * pull can actually peak at, not at what the images add in the end.
 */
export const MIN_FREE_BYTES_FOR_UPDATE = 4 * GIB;

/** Bytes as the operator reads them: `1.2 GB`. */
export const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;

/**
 * Bytes free on the filesystem that holds `dir`, or null when it cannot be
 * read.
 *
 * Docker's image store lives on the host (`/var/lib/docker`,
 * `/var/lib/containerd`), which the updater's and the setup container cannot
 * see. The install directory is bind-mounted in from the same host, and on a
 * default install (one root filesystem) it sits on the same disk. An install
 * that moved Docker's data root to another volume is measured on the wrong
 * disk.
 */
export function freeBytesAt(dir: string): number | null {
	try {
		const stats = statfsSync(dir);
		return Number(stats.bavail) * Number(stats.bsize);
	} catch {
		return null;
	}
}
