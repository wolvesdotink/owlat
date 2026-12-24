/**
 * Walking an HTML string the way the browser's tokenizer does, for the
 * remote-image strip in `postboxTrackers.ts`. String surgery only: the strip
 * runs where there is no DOM (the Convex agent pipeline), so this reads just
 * enough of the tokenizer to know which text is a tag, which attributes it
 * has, and which text (comments, raw-text elements) is not markup.
 */

/** One attribute of a tag, with the offsets of its value (quotes excluded). */
export interface TagAttribute {
	/** Lowercased. */
	name: string;
	/** As written, character references included. */
	value: string;
	start: number;
	end: number;
}

/**
 * The work a scan did, for tests that hold hostile input to linear cost by
 * counting it instead of timing it. `chars` is characters visited by loops and
 * searches, a failed search's whole span included; `steps` is per-item work
 * (tags handed to a replacer, rounds, element hints derived). Optional on
 * every entry point, so production callers pay one branch per search.
 */
export interface ScanWork {
	chars: number;
	steps: number;
}

/** `haystack.indexOf(needle, from)`, counting the characters it searched. */
function countedIndexOf(
	haystack: string,
	needle: string,
	from: number,
	work: ScanWork | undefined
): number {
	const found = haystack.indexOf(needle, from);
	if (work) work.chars += (found === -1 ? haystack.length : found + needle.length) - from;
	return found;
}

/**
 * `re.exec(input)` for a global or sticky regex, counting the span from its
 * `lastIndex` to the end of the match (or of the input when there is none).
 * The span is what a linear regex reads; a backtracking one reads more, which
 * no counter outside the engine sees.
 */
function countedExec(
	re: RegExp,
	input: string,
	work: ScanWork | undefined
): RegExpExecArray | null {
	const from = re.lastIndex;
	const match = re.exec(input);
	if (work) work.chars += (match ? match.index + match[0].length : input.length) - from;
	return match;
}

// The tokenizer states a start tag passes through between its name and `>`
// (HTML spec 13.2.5.8 onwards; the self-closing and after-quoted-value states
// behave like before-attribute-name here, so they share it).
const TAG_NAME = 0;
const BEFORE_ATTR_NAME = 1;
const ATTR_NAME = 2;
const AFTER_ATTR_NAME = 3;
const BEFORE_ATTR_VALUE = 4;
const DOUBLE_QUOTED = 5;
const SINGLE_QUOTED = 6;
const UNQUOTED = 7;
type TagState =
	| typeof TAG_NAME
	| typeof BEFORE_ATTR_NAME
	| typeof ATTR_NAME
	| typeof AFTER_ATTR_NAME
	| typeof BEFORE_ATTR_VALUE
	| typeof DOUBLE_QUOTED
	| typeof SINGLE_QUOTED
	| typeof UNQUOTED;

function isTagWhitespace(c: string): boolean {
	return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
}

function isAsciiAlpha(c: string): boolean {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

/**
 * Tokenize the tag whose name begins at `from` the way the browser does,
 * reporting each attribute (offsets into `html`) to `onAttr`. Returns
 * the index of the `>` that closes the tag, or -1 when the input ends first.
 * A `>` inside a quoted value does not close the tag, and a quote only opens a
 * value right after `=`: in a name or an unquoted value it is a character.
 * End tags tokenize their attributes the same way, so this reads them too.
 */
export function scanStartTag(
	html: string,
	from: number,
	onAttr?: (attr: TagAttribute) => void,
	work?: ScanWork
): number {
	const close = scanToTagEnd(html, from, onAttr);
	// The loop visits every character from `from` through the closing `>`.
	if (work) work.chars += (close === -1 ? html.length : close + 1) - from;
	return close;
}

function scanToTagEnd(
	html: string,
	from: number,
	onAttr: ((attr: TagAttribute) => void) | undefined
): number {
	let state: TagState = TAG_NAME;
	let nameStart = 0;
	let name = '';
	let valueStart = 0;
	for (let i = from; i < html.length; i++) {
		const c = html.charAt(i);
		switch (state) {
			case TAG_NAME:
				if (c === '>') return i;
				if (isTagWhitespace(c) || c === '/') state = BEFORE_ATTR_NAME;
				break;
			case BEFORE_ATTR_NAME:
				if (c === '>') return i;
				if (isTagWhitespace(c) || c === '/') break;
				// Anything else, `=` and quotes included, starts a name.
				nameStart = i;
				state = ATTR_NAME;
				break;
			case ATTR_NAME:
			case AFTER_ATTR_NAME:
				if (state === ATTR_NAME) {
					if (!isTagWhitespace(c) && c !== '/' && c !== '>' && c !== '=') break;
					name = html.slice(nameStart, i).toLowerCase();
					state = AFTER_ATTR_NAME;
				}
				if (isTagWhitespace(c)) break;
				if (c === '=') {
					state = BEFORE_ATTR_VALUE;
					break;
				}
				onAttr?.({ name, value: '', start: i, end: i });
				if (c === '>') return i;
				if (c === '/') {
					state = BEFORE_ATTR_NAME;
				} else {
					nameStart = i;
					state = ATTR_NAME;
				}
				break;
			case BEFORE_ATTR_VALUE:
				if (isTagWhitespace(c)) break;
				if (c === '>') {
					onAttr?.({ name, value: '', start: i, end: i });
					return i;
				}
				valueStart = c === '"' || c === "'" ? i + 1 : i;
				state = c === '"' ? DOUBLE_QUOTED : c === "'" ? SINGLE_QUOTED : UNQUOTED;
				break;
			case DOUBLE_QUOTED:
			case SINGLE_QUOTED:
				if (c !== (state === DOUBLE_QUOTED ? '"' : "'")) break;
				onAttr?.({ name, value: html.slice(valueStart, i), start: valueStart, end: i });
				state = BEFORE_ATTR_NAME;
				break;
			case UNQUOTED:
				if (!isTagWhitespace(c) && c !== '>') break;
				onAttr?.({ name, value: html.slice(valueStart, i), start: valueStart, end: i });
				if (c === '>') return i;
				state = BEFORE_ATTR_NAME;
				break;
		}
	}
	return -1;
}

/** The lowercased name of the tag whose name begins at `from`. */
function tagName(html: string, from: number, work: ScanWork | undefined): string {
	let end = from;
	while (end < html.length) {
		const c = html.charAt(end);
		if (isTagWhitespace(c) || c === '/' || c === '>') break;
		end++;
	}
	if (work) work.chars += end - from + 1;
	return html.slice(from, end).toLowerCase();
}

// Elements whose content is text up to their own end tag (RAWTEXT and RCDATA
// in the tokenizer), so an `<img` inside them is not a tag. The end tag is
// `</name` followed by whitespace, `/` or `>`, in any case. A Map, so a tag
// named after an Object.prototype member (`<constructor>`) finds nothing.
const TEXT_CONTENT_END: ReadonlyMap<string, RegExp> = new Map(
	['iframe', 'noembed', 'noframes', 'script', 'style', 'textarea', 'title', 'xmp'].map((name) => [
		name,
		new RegExp(`</${name}[\\t\\n\\f\\r />]`, 'gi'),
	])
);

/**
 * Where a comment's content and the comment itself end, for a `<!--` that ends
 * right before `from`. `<!-->` and `<!--->` close at once; otherwise the first
 * `-->` or `--!>` closes it, or the end of the input.
 */
function commentEnd(
	html: string,
	from: number,
	work: ScanWork | undefined
): { content: number; end: number } {
	if (html.charAt(from) === '>') return { content: from, end: from + 1 };
	if (html.startsWith('->', from)) return { content: from, end: from + 2 };
	let at = from;
	for (;;) {
		const dashes = countedIndexOf(html, '--', at, work);
		if (dashes === -1) return { content: html.length, end: html.length };
		if (html.charAt(dashes + 2) === '>') return { content: dashes, end: dashes + 3 };
		if (html.startsWith('!>', dashes + 2)) return { content: dashes, end: dashes + 4 };
		at = dashes + 1;
	}
}

/** Index just past a bogus comment (`<!…>`, `<?…>`, `</ …>`): its first `>`. */
function afterBogusComment(html: string, from: number, work: ScanWork | undefined): number {
	const close = countedIndexOf(html, '>', from, work);
	return close === -1 ? html.length : close + 1;
}

/** What `rewriteMarkup` does with each part; each returns the text to keep. */
export interface MarkupRewriter {
	/** A start tag, read whole. Attribute offsets are into `text`. */
	tag: (name: string, text: string, attrs: readonly TagAttribute[]) => string;
	/** The content of a `<style>` element. */
	styleSheet: (css: string) => string;
	/**
	 * Text the browser does not read as markup: the content of a comment or of
	 * another raw-text element, or a tag the input ends inside. Something else
	 * may still render it (Outlook reads conditional comments).
	 */
	skipped: (text: string) => string;
}

// Inside these the tree builder, not the tokenizer, decides whether `<style>`
// or `<title>` holds text (a `<frameset>` ignores them) and whether `<![CDATA[` runs to `]]>`.
const AMBIGUOUS_CONTEXT_RE = /<(?:svg|math|select|frameset)[\t\n\f\r />]/i;

/**
 * Hand every start tag, style sheet and skipped text to `rewriter`, in one
 * linear pass, and return the result. End tags, bogus comments (`<!DOCTYPE …>`,
 * `<?…>`) and plain text are stepped over. A construct the input ends inside
 * (an open comment, an unterminated quote) runs to the end, as in the browser.
 *
 * Where a browser could read the text differently from this tokenizer, the
 * text that makes the readings differ goes, so that a tag it hid cannot come
 * alive: raw text that holds a `<` and CDATA sections when the document has
 * SVG, MathML, a `<select>` or a `<frameset>`, and a `<script>` holding a `<!--`.
 * `</noscript` inside a tag, comment or raw text becomes text, because with
 * scripting on it would end the element there.
 */
export function rewriteMarkup(html: string, rewriter: MarkupRewriter, work?: ScanWork): string {
	const ambiguous = AMBIGUOUS_CONTEXT_RE.test(html);
	const hasNoscript = /<noscript/i.test(html);
	if (work) work.chars += 2 * html.length;
	let out = '';
	let from = 0;
	const put = (start: number, end: number, text: string) => {
		const safe = hasNoscript ? text.replace(/<(?=\/noscript)/gi, '&lt;') : text;
		out += html.slice(from, start) + safe;
		from = end;
	};
	const putSkipped = (start: number, end: number) => {
		if (start < end) put(start, end, rewriter.skipped(html.slice(start, end)));
	};
	let at = 0;
	let cdataEnd = 0;
	while (at < html.length) {
		const open = countedIndexOf(html, '<', at, work);
		if (open === -1) break;
		const next = html.charAt(open + 1);
		if (isAsciiAlpha(next)) {
			const attrs: TagAttribute[] = [];
			const close = scanStartTag(
				html,
				open + 1,
				(attr) => attrs.push({ ...attr, start: attr.start - open, end: attr.end - open }),
				work
			);
			if (close === -1) {
				// The input ends inside the tag: nothing after it is a tag.
				putSkipped(open, html.length);
				break;
			}
			const name = tagName(html, open + 1, work);
			if (work) work.steps += 1;
			at = close + 1;
			put(open, at, rewriter.tag(name, html.slice(open, at), attrs));
			const textEnd = TEXT_CONTENT_END.get(name);
			if (!textEnd && name !== 'plaintext') continue;
			let end = html.length;
			if (textEnd) {
				textEnd.lastIndex = at;
				end = countedExec(textEnd, html, work)?.index ?? end;
			}
			const content = html.slice(at, end);
			let kept = rewriter.skipped(name === 'style' ? rewriter.styleSheet(content) : content);
			if (work) work.chars += content.length;
			if (ambiguous ? content.includes('<') : name === 'script' && content.includes('<!--')) {
				kept = '';
			}
			put(at, end, kept);
			at = end;
		} else if (next === '/') {
			const after = html.charAt(open + 2);
			if (isAsciiAlpha(after)) {
				const close = scanStartTag(html, open + 2, undefined, work);
				if (close === -1) {
					putSkipped(open, html.length);
					break;
				}
				at = close + 1;
				// The leading `</` stays; only what its attributes hold is guarded.
				if (hasNoscript) put(open + 2, at, html.slice(open + 2, at));
			} else if (after === '>') {
				at = open + 3;
			} else {
				at = afterBogusComment(html, open + 2, work);
			}
		} else if (next === '!') {
			if (html.startsWith('--', open + 2)) {
				const comment = commentEnd(html, open + 4, work);
				putSkipped(open + 4, comment.content);
				at = comment.end;
			} else {
				const isCdata = ambiguous && html.startsWith('[CDATA[', open + 2);
				// Searched for once when there is none left, so a flood stays linear.
				if (isCdata && cdataEnd !== -1) cdataEnd = countedIndexOf(html, ']]>', open, work);
				if (isCdata && cdataEnd !== -1) at = cdataEnd + 3;
				else at = afterBogusComment(html, open + 2, work);
				if (isCdata) put(open, at, ' ');
			}
		} else if (next === '?') {
			at = afterBogusComment(html, open + 1, work);
		} else {
			// A `<` that starts no tag is text.
			at = open + 1;
		}
	}
	return out + html.slice(from);
}
