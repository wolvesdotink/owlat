import { defaultTreeAdapter as tree, parse, type DefaultTreeAdapterTypes } from 'parse5';
import { resolveConditionals } from '../../simulators/word';

const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
/** Elements whose start tag may be left out. */
const OPTIONAL = /^(?:html|head|body|tbody|colgroup)$/;
/** What a heading may hold, of the elements an author can write. */
const IN_HEADING =
	/^(?:a|b|br|code|em|font|i|img|input|label|mark|picture|s|small|source|span|strike|strong|sub|sup|u)$/;

/** VML is XML, where `/>` closes an element. */
const closeVml = (html: string): string =>
	html.replace(/<([a-z]+:[\w-]+)((?:[^">]|"[^"]*")*)\/>/g, '<$1$2></$1>');

/**
 * What an HTML parser changes to make a tree of `html`: elements it adds, moves
 * or closes by itself. A paragraph or another block in a heading counts too:
 * this parser accepts it, but it is not valid and mail clients differ on it.
 * Markup that is invalid but read the same everywhere, such as a list directly
 * inside a list, does not count.
 */
const problemsIn = (html: string): string[] => {
	const problems = new Set<string>();
	const document = parse(html, {
		sourceCodeLocationInfo: true,
		onParseError: ({ code, startOffset }) => {
			problems.add(`${code}: ${html.slice(startOffset, startOffset + 60)}`);
		},
	});
	const visit = (parent: DefaultTreeAdapterTypes.ParentNode, path: string, end: number): void => {
		// Where the parser moved nothing, siblings stand in the order of the source.
		let last = 0;
		for (const node of parent.childNodes) {
			const at = node.sourceCodeLocation;
			if (at) {
				if (at.startOffset < last || at.endOffset > end) {
					problems.add(`${node.nodeName} moved in ${path}`);
				}
				last = at.endOffset;
			}
			if (!tree.isElementNode(node)) continue;
			const name = node.tagName;
			const tags = node.sourceCodeLocation;
			if (!tags?.startTag) {
				if (!OPTIONAL.test(name)) problems.add(`<${name}> added in ${path}`);
			} else if (!tags.endTag && !VOID.test(name)) {
				problems.add(`<${name}> closed early in ${path}`);
			}
			const heading = / (h[1-6])(?= |$)/.exec(path)?.[1];
			if (heading && !IN_HEADING.test(name)) problems.add(`<${name}> in <${heading}>`);
			visit(node, `${path} ${name}`, at?.endOffset ?? end);
		}
	};
	visit(document, '', html.length);
	return [...problems];
};

/** `problemsIn` the email as browsers read it and as Outlook on Windows does. */
export const structureProblems = (html: string): string[] => [
	...problemsIn(html),
	...problemsIn(closeVml(resolveConditionals(html))).map((problem) => `Outlook: ${problem}`),
];
