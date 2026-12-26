'use node';

import { escapeHtml } from '@owlat/shared/html';
import { parseFragment } from 'parse5';
import { elementsOf, nodesOf, type CommentNode, type ParentNode } from './htmlTree';

/**
 * Send composition (module) — links in Outlook's conditional comments.
 *
 * Outlook on Windows shows some links from markup of its own: the VML shape of
 * a rounded button or a video thumbnail. That markup sits in a conditional
 * comment, which is one text node to the HTML parser, so a pass over the
 * document's `<a>` elements does not reach it.
 */

/** The comments holding markup for Outlook, the only ones some client renders. */
export function conditionalComments(root: ParentNode): CommentNode[] {
	return nodesOf(root).filter(
		(node): node is CommentNode => node.nodeName === '#comment' && /^\[if\b/i.test(node.data)
	);
}

/**
 * The content of a conditional comment with `retarget` applied to the links in
 * it, and without their `data-no-track` markers, which keep a link as it is.
 *
 * The content is cut out of the middle of a document (one comment opens the
 * table that another one closes), so it is parsed only to find the attributes;
 * the edits go into the source. Every other byte stays, and a new address is
 * escaped, `>` included, so it can end neither its attribute nor the comment.
 */
export function retargetOutlookLinks(data: string, retarget: (href: string) => string): string {
	if (!/href/i.test(data)) return data;
	const edits = new Map<number, { end: number; text: string }>();
	const fragment = parseFragment(data, { sourceCodeLocationInfo: true });
	for (const { tagName, attrs, sourceCodeLocation } of elementsOf(fragment)) {
		if (tagName !== 'a' && !tagName.startsWith('v:')) continue;
		const places = sourceCodeLocation?.attrs;
		const marker = places?.['data-no-track'];
		if (marker) {
			edits.set(marker.startOffset, { end: marker.endOffset, text: '' });
			continue;
		}
		const place = places?.['href'];
		const href = attrs.find((attr) => attr.name === 'href' && !attr.prefix)?.value;
		if (!place || !href) continue;
		const target = retarget(href);
		if (target === href) continue;
		edits.set(place.startOffset, { end: place.endOffset, text: `href="${escapeHtml(target)}"` });
	}

	let out = '';
	let last = 0;
	for (const [start, { end, text }] of [...edits].sort(([a], [b]) => a - b)) {
		out += data.slice(last, start) + text;
		last = end;
	}
	return out + data.slice(last);
}
