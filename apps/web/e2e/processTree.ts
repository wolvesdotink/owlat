import { spawnSync } from 'node:child_process';
import { signalGroup } from '../../../scripts/dev-stack/supervise';

/**
 * The process groups of `root` and of everything it started, from
 * `ps -eo pid=,ppid=,pgid=` output. Playwright starts the app server and each
 * browser in a group of their own, so its own group alone misses them.
 */
export function descendantGroups(table: string, root: number): number[] {
	const children = new Map<number, number[]>();
	const groupOf = new Map<number, number>();
	for (const line of table.split('\n')) {
		const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
		if (!pid || !parent || !group) continue;
		groupOf.set(pid, group);
		children.set(parent, [...(children.get(parent) ?? []), pid]);
	}
	const groups = new Set<number>();
	const pending = groupOf.has(root) ? [root] : [];
	for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
		groups.add(groupOf.get(pid)!);
		pending.push(...(children.get(pid) ?? []));
	}
	return [...groups];
}

/**
 * SIGKILLs `root`, which must lead a process group of its own, and everything
 * it started. Only works while `root` is alive: its children lose their parent
 * with it.
 */
export function killTree(root: number): void {
	const table = spawnSync('ps', ['-eo', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
	const groups = table.status === 0 ? descendantGroups(table.stdout, root) : [root];
	for (const group of groups) signalGroup(group, 'SIGKILL');
}
