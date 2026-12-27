/**
 * Block module: rawHtml.
 *
 * Escape hatch for hand-written HTML. Content is held to the allowlist in
 * `sanitize.ts`; `validate` tells the author what that removes. Only
 * supported at root placement — nesting raw HTML inside columns/containers
 * is asking for malformed email output.
 */

import { fullSupport } from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import { renderAuthorHtml } from '../../helpers/authorHtml';
import { stripHtml } from '../../helpers/text';
import { checkShape, isString } from '../../helpers/validation';
import { describeRemovedMarkup } from './removedMarkup';

// A tag is read up to the next `<` and a number from its first digit: starting
// again inside a long one would cost the square of its length.
const TABLE_STYLES = /<(?:table|t[dh])\b[^<>]*?\sstyle\s*=\s*(["'])(.*?)\1/gis;
const BORDER_WIDTH =
	/(?:^|;)\s*border(?:-(?:top|right|bottom|left|width))?\s*:[^;]*(?<!\d)0*[1-9]\d*(?:p[xt]|r?em)/i;
const RADIUS = /(?:^|;)\s*border-radius\s*:[^;]*[1-9]/i;
const KEEPS_CORNERS = /border-collapse\s*:\s*separate\s*!\s*important/i;

/**
 * Whether a table or cell has rounded borders that show square: the head style
 * collapses the borders of every table, and only an inline `!important` outranks
 * it. One table that keeps them is taken to mean the author knows.
 */
const hasSquaredCorners = (html: string): boolean =>
	!KEEPS_CORNERS.test(html) &&
	[...html.matchAll(TABLE_STYLES)].some(
		([, , style]) => BORDER_WIDTH.test(style!) && RADIUS.test(style!)
	);

export const rawHtmlModule: BlockModule<'rawHtml'> = {
	type: 'rawHtml',
	placements: ['root'] as readonly Placement[],

	html({ content, ctx }) {
		return renderAuthorHtml(content, ctx);
	},

	plaintext({ content }) {
		return stripHtml(content.html || '');
	},

	createDefault() {
		return { html: '<!-- Your custom HTML here -->' };
	},

	compatibility: {
		features: [
			{
				feature: 'Custom HTML',
				description: 'Raw HTML injection',
				support: {
					...fullSupport,
					gmail: 'partial',
					gmailApp: 'partial',
					outlookDesktop: 'partial',
					yahooMail: 'partial',
				},
				fallback: 'Email clients may strip certain CSS and HTML tags',
				owlatHandled: false,
			},
		],
	},

	validate({ block, content, ctx }) {
		// Shape
		checkShape(
			content as unknown as Record<string, unknown>,
			[
				{
					field: 'html',
					check: isString,
					code: 'RAWHTML_HTML_TYPE',
					message: 'html must be a string',
				},
			],
			block.id,
			'rawHtml',
			ctx.issues
		);

		// Semantic: say what the sanitizer removes, which it does silently
		if (typeof content.html !== 'string') return;
		const html = content.html;
		const warn = (code: string, message: string) =>
			ctx.issues.push({
				blockId: block.id,
				blockType: 'rawHtml',
				severity: 'warning',
				code,
				message,
			});
		if (/<script[\s>]/i.test(html)) {
			warn(
				'RAWHTML_SCRIPT_TAG',
				'HTML contains <script> tags which will be stripped during rendering'
			);
		}
		if (/\bon\w+\s*=/i.test(html)) {
			warn(
				'RAWHTML_INLINE_HANDLERS',
				'HTML contains inline event handlers (onclick, onload, etc.) which will be stripped during rendering'
			);
		}
		if (/<iframe[\s>]/i.test(html)) {
			warn(
				'RAWHTML_IFRAME',
				'HTML contains <iframe> tags, which are removed when the email renders'
			);
		}
		if (/<style[\s>]/i.test(html)) {
			warn(
				'RAWHTML_STYLE_TAG',
				'HTML contains <style> elements, which are removed when the email renders. Write the styles inline, in style attributes'
			);
		}
		if (/<!(?:--)?\[if\b/i.test(html)) {
			warn(
				'RAWHTML_CONDITIONAL_COMMENT',
				'HTML contains Outlook conditional comments, which are removed when the email renders. Markup inside <!--[if mso]> is not sent, and markup meant for other clients shows in Outlook too'
			);
		}
		if (hasSquaredCorners(html)) {
			warn(
				'RAWHTML_SQUARE_CORNERS',
				'Rounded borders on a table show with square corners. Add border-collapse:separate!important to the style of the <table>'
			);
		}
		const removed = describeRemovedMarkup(html);
		if (removed) warn('RAWHTML_REMOVED', `Removed when the email renders: ${removed}`);
	},
};
