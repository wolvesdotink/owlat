/**
 * `dev:stack prune` deletes data, so these cases pin what it must leave alone:
 * a checkout that still exists, a stack with containers, and any volume the dev
 * stack did not create.
 */
import { describe, expect, it } from 'vitest';
import { composeProjectName } from '../dev-stack/config';
import { orphanVolumes, worktreePaths } from '../dev-stack/prune';

const gone = composeProjectName('/work/gone');
const live = composeProjectName('/work/live');
const row = (project: string, volume = 'convex-data', links = '0', name = `${project}_${volume}`) =>
	[name, links, '120MB', project].join('\t');
const names = (...rows: string[]) =>
	orphanVolumes(`${rows.join('\n')}\n`, new Set([live])).map((volume) => volume.name);

describe('orphanVolumes', () => {
	it('lists both volumes of a stack whose checkout is gone', () => {
		expect(names(row(gone), row(gone, 'redis-data'))).toEqual([
			`${gone}_convex-data`,
			`${gone}_redis-data`,
		]);
	});

	it('keeps the data of a checkout git still lists', () => {
		expect(names(row(live))).toEqual([]);
	});

	it('keeps a volume that a container still uses', () => {
		expect(names(row(gone, 'convex-data', '1'))).toEqual([]);
	});

	it.each([
		['a production install', row('owlat')],
		['another project', row('shop-dev-1234abcd')],
		['a volume with no Compose project', row('', 'convex-data', '0', 'notes')],
		['a volume the dev stack does not define', row(gone, 'backups')],
		['a volume whose name does not match its project', row(gone, 'convex-data', '0', 'mine')],
		['a row of another shape', 'unexpected'],
	])('keeps %s', (_name, line) => {
		expect(names(line)).toEqual([]);
	});
});

describe('worktreePaths', () => {
	it('reads every checkout, also one with a line break in its path', () => {
		const output =
			'worktree /work/live\0HEAD abc\0branch refs/heads/main\0\0worktree /a\nb\0bare\0\0';
		expect(worktreePaths(output)).toEqual(['/work/live', '/a\nb']);
	});
});
