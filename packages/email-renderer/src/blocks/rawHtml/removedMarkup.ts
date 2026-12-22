/**
 * What `sanitizeRawHtml` takes out of a raw HTML block, for the author. It
 * compares the elements going in with the ones coming out instead of applying
 * the policy a second time, so it cannot disagree with the sanitizer.
 */

import sanitizeHtml from 'sanitize-html';
import { RAW_HTML_POLICY, sanitizeRawHtml } from '../../sanitize';

/** Names listed per kind before the rest is only counted. */
const MAX_NAMES = 10;

/** Reported by the validator under codes of their own. */
const REPORTED_TAGS: ReadonlySet<string> = new Set(['script', 'style', 'iframe']);

const KEPT_TAGS: ReadonlySet<string> = new Set(RAW_HTML_POLICY.tags);

interface MarkupCounts {
	tags: Map<string, number>;
	attributes: Map<string, number>;
	styles: Map<string, number>;
}

const count = (counts: Map<string, number>, key: string) =>
	counts.set(key, (counts.get(key) ?? 0) + 1);

function countMarkup(html: string): MarkupCounts {
	const counts: MarkupCounts = { tags: new Map(), attributes: new Map(), styles: new Map() };
	// Only the parser is wanted here; the output is discarded.
	sanitizeHtml(html, {
		allowedTags: [],
		allowedAttributes: {},
		onOpenTag: (tag, attribs) => {
			if (REPORTED_TAGS.has(tag)) return;
			count(counts.tags, tag);
			// A removed tag takes its attributes with it; naming the tag says it.
			if (!KEPT_TAGS.has(tag)) return;
			for (const [name, value] of Object.entries(attribs)) {
				if (name === 'style') {
					for (const match of value.matchAll(/(?:^|;)\s*([\w-]+)\s*:/g)) {
						count(counts.styles, match[1]!.toLowerCase());
					}
				} else if (!name.startsWith('on') && value !== '') {
					count(counts.attributes, `${name} on <${tag}>`);
				}
			}
		},
	});
	return counts;
}

function removedNames(before: Map<string, number>, after: Map<string, number>): string[] {
	return [...before].filter(([name, n]) => n > (after.get(name) ?? 0)).map(([name]) => name);
}

function listed(kind: string, names: string[]): string[] {
	if (names.length === 0) return [];
	const rest = names.length - MAX_NAMES;
	return [`${kind} ${names.slice(0, MAX_NAMES).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`];
}

/** The removed tags, attributes and styles in words, or null when all are kept. */
export function describeRemovedMarkup(html: string): string | null {
	const before = countMarkup(html);
	const after = countMarkup(sanitizeRawHtml(html));
	const parts = [
		...listed(
			'tags',
			removedNames(before.tags, after.tags).map((tag) => `<${tag}>`)
		),
		...listed('attributes', removedNames(before.attributes, after.attributes)),
		...listed('styles', removedNames(before.styles, after.styles)),
	];
	return parts.length > 0 ? parts.join('; ') : null;
}
