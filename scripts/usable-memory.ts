/**
 * How much memory a new process can still take on this machine, in MB: the
 * smaller of what the system has available and what is left under the limits of
 * the control groups this process runs in. A desktop session or a container is
 * often capped well below the machine's memory, and the kernel kills processes
 * at that cap while `free` still shows gigabytes.
 *
 * Node's process.availableMemory() is not enough: it counts the page cache as
 * used, and a busy checkout fills that cache with files the kernel would drop.
 */
import { readFileSync } from 'node:fs';
import { freemem, totalmem } from 'node:os';
import { dirname, join } from 'node:path';

const MB = 1024 * 1024;
const CGROUP_ROOT = '/sys/fs/cgroup';

export type ReadText = (path: string) => string | undefined;

const readText: ReadText = (path) => {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return undefined;
	}
};

/** Bytes left under one cgroup's limit, or undefined when it has none. */
function cgroupRoom(directory: string, read: ReadText): number | undefined {
	const limit = Number(read(join(directory, 'memory.max')) ?? NaN);
	const current = Number(read(join(directory, 'memory.current')) ?? NaN);
	if (!Number.isFinite(limit) || !Number.isFinite(current)) return undefined;
	const stat = new Map(
		(read(join(directory, 'memory.stat')) ?? '').split('\n').map((line) => {
			const [key = '', value] = line.split(' ');
			return [key, Number(value)] as const;
		})
	);
	// tmpfs pages are counted as file cache, but nothing can reclaim them.
	const reclaimable =
		(stat.get('file') ?? 0) - (stat.get('shmem') ?? 0) + (stat.get('slab_reclaimable') ?? 0);
	return limit - current + Math.max(0, reclaimable);
}

/**
 * macOS keeps nearly all memory in use as cache and leaves it out of the free
 * figure, which would read as a full machine. Half the memory stands in there.
 */
export function systemFreeMemory(platform: string = process.platform): number {
	return platform === 'darwin' ? totalmem() / 2 : freemem();
}

export function usableMemoryMb(
	systemFree: number = systemFreeMemory(),
	read: ReadText = readText
): number {
	let usable = systemFree;
	const own = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup') ?? '')?.[1];
	// A limit on any ancestor applies too.
	for (let path = own; path && path !== '/'; path = dirname(path))
		usable = Math.min(usable, cgroupRoom(join(CGROUP_ROOT, path), read) ?? Infinity);
	return Math.max(0, Math.floor(usable / MB));
}
