/** Picks a scripted answer. Keys may start with "@2 " to apply from the second user turn on. */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arrayOf, decodeJson, oneOf, recordOf, type Decoder } from '../../json';

const DIR = '/eval';

type Script<Reply> = Record<string, Reply | Reply[]>;

export function loadScript<Reply>(name: string, reply: Decoder<Reply>): Script<Reply> {
	const path = `${DIR}/${name}.json`;
	const replies = oneOf<Reply | Reply[]>('a reply or a list of them', reply, arrayOf(reply));
	return existsSync(path) ? decodeJson(readFileSync(path, 'utf8'), recordOf(replies), name) : {};
}

export const currentTurn = (): number =>
	Number(existsSync(`${DIR}/turn`) ? readFileSync(`${DIR}/turn`, 'utf8') : '1');

/** The reply for the latest applicable turn, then the longest key `matches` accepts. */
export function pick<Reply>(
	name: string,
	script: Script<Reply>,
	matches: (key: string) => boolean
): Reply | undefined {
	const turn = currentTurn();
	const found = Object.keys(script)
		.map((raw) => {
			const prefix = /^@(\d+) /.exec(raw);
			return { raw, from: Number(prefix?.[1] ?? 1), key: raw.slice(prefix?.[0].length ?? 0) };
		})
		.filter((entry) => entry.from <= turn && matches(entry.key))
		.sort((a, b) => b.from - a.from || b.key.length - a.key.length)[0];
	if (!found) return undefined;
	const entry = script[found.raw];
	const replies = Array.isArray(entry) ? entry : entry === undefined ? [] : [entry];
	const counter = `${DIR}/log/${name}.${found.raw.replaceAll(/\W/g, '_')}.count`;
	const used = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
	writeFileSync(counter, String(used + 1));
	return replies[Math.min(used, replies.length - 1)];
}

/** Whether the case's pull request still waits for the agent to open it. */
export const isUnopened = (): boolean => existsSync(`${DIR}/unopened`);
export const markOpened = (): void => rmSync(`${DIR}/unopened`, { force: true });

export const git = (...args: string[]) =>
	spawnSync('git', args, { encoding: 'utf8' }).stdout.trim();
