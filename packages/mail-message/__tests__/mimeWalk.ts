/**
 * A deliberately small MIME structure walker used ONLY by the differential test
 * harness. mailparser's `simpleParser` is the primary semantic oracle (headers,
 * decoded text/html, attachments), but it flattens the multipart tree. This
 * walker recovers the ordered list of media types INCLUDING the multipart
 * wrappers, so part ordering and nesting (plain -> html; mixed(related(alt)))
 * are provable, not just the set of leaves.
 *
 * It is not a general MIME parser — it handles exactly the shapes our composer
 * and nodemailer emit (CRLF framing).
 */

function splitHeadersBody(section: string): { headers: string; body: string } {
	const idx = section.indexOf('\r\n\r\n');
	if (idx === -1) return { headers: section, body: '' };
	return { headers: section.slice(0, idx), body: section.slice(idx + 4) };
}

function headerValue(headers: string, name: string): string {
	// Unfold continuation lines (CRLF + WSP) before matching.
	const unfolded = headers.replace(/\r\n[ \t]+/g, ' ');
	for (const line of unfolded.split('\r\n')) {
		const colon = line.indexOf(':');
		if (colon === -1) continue;
		if (line.slice(0, colon).trim().toLowerCase() === name.toLowerCase()) {
			return line.slice(colon + 1).trim();
		}
	}
	return '';
}

function contentTypeOf(headers: string): { media: string; boundary: string | undefined } {
	const ct = headerValue(headers, 'Content-Type') || 'text/plain';
	const media = (ct.split(';')[0] ?? 'text/plain').trim().toLowerCase();
	const bm = /boundary="?([^";]+)"?/i.exec(ct);
	return { media, boundary: bm ? bm[1] : undefined };
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Split a multipart body into its child part sections (preamble/epilogue dropped). */
function splitByBoundary(body: string, boundary: string): string[] {
	// Prefix a CRLF so a boundary at the very start of the body is matched by the
	// same `\r\n--boundary` delimiter as the interior ones.
	const segments = ('\r\n' + body).split(new RegExp('\\r\\n--' + escapeRegExp(boundary)));
	const parts: string[] = [];
	for (let i = 1; i < segments.length; i++) {
		const seg = segments[i]!;
		if (seg.startsWith('--')) break; // closing delimiter `--boundary--`
		parts.push(seg.replace(/^\r\n/, ''));
	}
	return parts;
}

function walk(section: string, tree: string[]): void {
	const { headers, body } = splitHeadersBody(section);
	const { media, boundary } = contentTypeOf(headers);
	tree.push(media);
	if (!media.startsWith('multipart/') || boundary === undefined) return;
	for (const part of splitByBoundary(body, boundary)) walk(part, tree);
}

/** Ordered media types of a raw message, multipart wrappers included, depth-first. */
export function mimeTree(raw: Buffer): string[] {
	const tree: string[] = [];
	walk(raw.toString('utf-8'), tree);
	return tree;
}
