/**
 * A profile is everything the agent is told besides the repository: the system
 * prompt appended by the host app, the managed and the global CLAUDE.md, the
 * skills and the T3 tool descriptions. It is a plain directory, so a variant is
 * a copy with a changed file:
 *
 *   system-append.md    appended to Claude Code's own system prompt
 *   managed-CLAUDE.md   /etc/claude-code/CLAUDE.md
 *   home/CLAUDE.md      ~/.claude/CLAUDE.md
 *   home/skills/        ~/.claude/skills
 *   t3-tools.json       tool definitions the stub T3 server offers
 *   repo/               files laid over the repository (optional)
 *
 * The repository's own instructions and scripts come from the checkout the eval
 * runs from, working tree included, unless the profile's repo/ overrides them.
 */
import { spawnSync } from 'node:child_process';
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	arrayOf,
	decodeJson,
	JsonShapeError,
	literal,
	object,
	optional,
	string,
	unchecked,
} from '../../json';
import { PROFILES } from './paths';

const recordedShape = object({
	type: literal('api-request-shape'),
	timestamp: string,
	shape: object({
		system: arrayOf(object({ text: string })),
		tools: optional(
			arrayOf(
				object({ name: string, description: optional(string), input_schema: optional(unchecked) })
			)
		),
	}),
});
type RecordedShape = ReturnType<typeof recordedShape>;
type RecordedTool = NonNullable<RecordedShape['shape']['tools']>[number];

const T3_PREFIX = 'mcp__t3-code__';
/** The host app's text starts here; Claude Code's own prompt comes before it. */
const APPEND_MARKERS = ['<runtime_info>', '## T3 Code orchestration'];

function newestTranscripts(limit: number): string[] {
	const base = join(homedir(), '.claude/projects');
	return readdirSync(base)
		.flatMap((dir) => {
			const path = join(base, dir);
			return statSync(path).isDirectory()
				? readdirSync(path)
						.filter((name) => name.endsWith('.jsonl'))
						.map((name) => join(path, name))
				: [];
		})
		.map((path) => ({ path, at: statSync(path).mtimeMs }))
		.sort((a, b) => b.at - a.at)
		.slice(0, limit)
		.map((entry) => entry.path);
}

/** The request shapes Claude Code records: the real system prompt and tool schemas. */
function recordedShapes(path: string): RecordedShape[] {
	const grep = spawnSync('grep', ['-a', '"api-request-shape"', path], {
		encoding: 'utf8',
		maxBuffer: 512 * 1024 * 1024,
	});
	return grep.stdout
		.split('\n')
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [decodeJson(line, recordedShape, 'request shape')];
			} catch (error) {
				if (error instanceof JsonShapeError) return [];
				throw error;
			}
		});
}

export function snapshot(name: string): string {
	const dir = join(PROFILES, name);
	if (existsSync(dir)) throw new Error(`${dir} exists; pick another name or delete it`);
	const tools = new Map<string, { at: string; tool: RecordedTool }>();
	let append: { at: string; text: string } | undefined;
	for (const path of newestTranscripts(300)) {
		for (const { timestamp, shape } of recordedShapes(path)) {
			for (const tool of shape.tools ?? []) {
				const seen = tools.get(tool.name);
				if (tool.name.startsWith(T3_PREFIX) && tool.description && (!seen || seen.at < timestamp))
					tools.set(tool.name, { at: timestamp, tool });
			}
			const text = shape.system.at(-1)?.text ?? '';
			const starts = APPEND_MARKERS.map((marker) => text.indexOf(marker)).filter((at) => at >= 0);
			if (starts.length > 0 && (!append || append.at < timestamp))
				append = { at: timestamp, text: text.slice(Math.min(...starts)) };
		}
	}
	mkdirSync(join(dir, 'home'), { recursive: true });
	writeFileSync(join(dir, 'system-append.md'), append?.text ?? '');
	const list = [...tools.values()].map(({ tool }) => ({
		name: tool.name.slice(T3_PREFIX.length),
		description: tool.description,
		inputSchema: tool.input_schema,
	}));
	writeFileSync(join(dir, 't3-tools.json'), `${JSON.stringify(list, null, '\t')}\n`);
	const copies = [
		['/etc/claude-code/CLAUDE.md', 'managed-CLAUDE.md'],
		[join(homedir(), '.claude/CLAUDE.md'), 'home/CLAUDE.md'],
		[join(homedir(), '.claude/skills'), 'home/skills'],
	] as const;
	for (const [from, to] of copies)
		if (existsSync(from)) cpSync(from, join(dir, to), { recursive: true, dereference: true });
	for (const unused of ['home/skills/.trash', 'home/skills/synced'])
		rmSync(join(dir, unused), { recursive: true, force: true });
	return dir;
}

/** A new profile that starts as a copy of another. */
export function fork(from: string, to: string): string {
	const target = join(PROFILES, to);
	if (existsSync(target)) throw new Error(`${target} exists`);
	cpSync(join(PROFILES, from), target, { recursive: true });
	return target;
}
