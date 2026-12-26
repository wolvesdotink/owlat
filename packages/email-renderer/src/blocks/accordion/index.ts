/**
 * Block module: accordion.
 *
 * Without the head CSS every section is a header and its open content. The
 * CSS adds the toggle where it works (see `addInteractiveRules`): a hidden,
 * always checked "gate" input closes the sections, and each section's own
 * input opens it again.
 *
 * Composite: recurses into each section's items via `args.walk` at the
 * `container` placement.
 */

import { itemToBlock, type BlockModule, type Placement } from '../_module';
import { escapeAttr, escapeCss, escapeHtml } from '../../sanitize';
import {
	addInteractiveRules,
	checkedToggleDifferences,
	checkedToggleSupport,
} from '../../helpers/interactive';
import { innerWidth } from '../../helpers/contentWidth';
import { coveringCellClass, ownBackground } from '../../helpers/table';
import { px } from '../../helpers/padding';
import { longWordStyles } from '../../helpers/text';
import { notMso, openLayoutTable } from '../../outlook';
import { checkShape, isString, isArray, isObject } from '../../helpers/validation';

/** Pixels around a section's items. */
const CONTENT_PADDING = 16;
const FRAME_BORDER = 1;

const GATE = '.owlat-acc-gate:checked~div';
const OPEN = '.owlat-acc-toggle:checked+table';

// The inputs come back as invisible but focusable, so a keyboard can reach them.
const TOGGLE_RULES =
	`${GATE} .owlat-acc-content{display:none}` +
	`${OPEN}+.owlat-acc-content{display:table}` +
	`${GATE} .owlat-acc-icon{display:inline-block!important}` +
	`${OPEN} .owlat-acc-icon{transform:rotate(180deg)}` +
	`${GATE} label{cursor:pointer}` +
	`${GATE} .owlat-acc-toggle{display:block!important;position:absolute;opacity:0}` +
	`${GATE} .owlat-acc-toggle:focus-visible+table{outline:2px solid}`;

export const accordionModule: BlockModule<'accordion'> = {
	type: 'accordion',
	placements: ['root'] as readonly Placement[],

	isEmpty(content) {
		return !content.sections || content.sections.length === 0;
	},

	preflight({ ctx }) {
		ctx.warnings.push(
			'Accordion sections only open and close in Apple Mail, iOS Mail and Samsung Mail. Other clients, Gmail and Outlook among them, show every section open.'
		);
	},

	html({ block, content, ctx, walk, width }) {
		const headerBg = escapeCss(content.headerBackgroundColor || '#f5f5f5');
		const headerColor = escapeCss(content.headerTextColor || '#333333');
		const headerFontSize = px(content.headerFontSize, 0) || 16;
		const contentBg = escapeCss(content.contentBackgroundColor || '#ffffff');
		const iconColor = escapeCss(content.iconColor || '#666666');
		const sectionBorder = escapeCss(content.sectionBorderColor || '#e0e0e0');
		const borderRadius = px(content.borderRadius, 0);
		const arrowSide = ctx.direction === 'rtl' ? 'left' : 'right';
		const headerFontFamily = escapeCss(ctx.theme.fontFamily);
		const ownHeader = ownBackground(headerBg);
		const headerClass = ownHeader ? ` class="${ownHeader}"` : '';
		const contentClass = coveringCellClass(content, contentBg, ctx);
		// One radio group per Block: a shared name would let a second single-open
		// accordion in the same email close this one's open section.
		const radioGroupName = `owlat-accordion-${escapeAttr(block.id)}`;

		const itemWidth = innerWidth(width, 2 * FRAME_BORDER, 2 * CONTENT_PADDING);

		const sections = content.sections
			.map((section, idx) => {
				const isInitiallyExpanded = content.initialExpanded === idx;
				const inputType = content.allowMultiple ? 'checkbox' : 'radio';
				const sectionId = escapeAttr(section.id);
				const inputName = content.allowMultiple ? `owlat-acc-${sectionId}` : radioGroupName;
				const checkedAttr = isInitiallyExpanded ? ' checked' : '';

				// The header has the same border and padding as the items.
				const breaks = longWordStyles(String(section.title), headerFontSize, itemWidth)
					.map((style) => `;${style}`)
					.join('');

				const childHtml = section.items
					.map((item) => walk(itemToBlock(item), itemWidth, 'container'))
					.filter(Boolean)
					.join('');

				const input = notMso(
					`<input type="${inputType}" name="${inputName}" id="owlat-acc-${sectionId}" class="owlat-acc-toggle" style="display:none"${checkedAttr} />`
				);
				// Outlook desktop pads table cells only, so the header cell carries
				// the label's padding for it.
				return (
					`<div style="border-bottom:1px solid ${sectionBorder}">` +
					input +
					`${openLayoutTable()}<tr><td${headerClass} style="background-color:${headerBg};padding:0;mso-padding-alt:12px 16px">` +
					`<label for="owlat-acc-${sectionId}" style="display:block;padding:12px 16px;color:${headerColor};font-size:${headerFontSize}px;font-family:${headerFontFamily}${breaks}">` +
					notMso(
						`<span class="owlat-acc-icon" aria-hidden="true" style="display:none;float:${arrowSide};color:${iconColor};font-size:20px;line-height:${headerFontSize}px">&#9660;</span>`
					) +
					// The dark styles recolour a span, but no label.
					`<span>${escapeHtml(section.title)}</span></label></td></tr></table>` +
					`${openLayoutTable('', ' class="owlat-acc-content" width="100%"')}<tr><td${contentClass} style="background-color:${contentBg};padding:${CONTENT_PADDING}px">` +
					childHtml +
					`</td></tr></table></div>`
				);
			})
			.join('');

		addInteractiveRules(ctx, TOGGLE_RULES);
		const gate = notMso(
			`<input type="checkbox" class="owlat-acc-gate" style="display:none" checked />`
		);

		const radiusCss = borderRadius > 0 ? `border-radius:${borderRadius}px;overflow:hidden;` : '';

		return `${openLayoutTable()}<tr><td>${gate}<div style="border:${FRAME_BORDER}px solid ${sectionBorder};${radiusCss}">${sections}</div></td></tr></table>`;
	},

	plaintext({ content, walk }) {
		return content.sections
			.map((section) => {
				const childParts: string[] = [];
				for (const item of section.items) {
					const text = walk(itemToBlock(item));
					if (text) childParts.push(text);
				}
				return `== ${section.title} ==\n${childParts.join('\n')}`;
			})
			.join('\n\n');
	},

	createDefault() {
		return {
			sections: [
				{ id: 'sec-1', title: 'Section 1', items: [] },
				{ id: 'sec-2', title: 'Section 2', items: [] },
			],
			allowMultiple: false,
			initialExpanded: 0,
			headerBackgroundColor: '#f5f5f5',
			headerTextColor: '#333333',
			headerFontSize: 16,
			contentBackgroundColor: '#ffffff',
			iconColor: '#666666',
			sectionBorderColor: '#e0e0e0',
		};
	},

	compatibility: {
		features: [
			{
				feature: 'CSS-only toggle',
				description: 'Expandable/collapsible sections using :checked selector',
				support: checkedToggleSupport,
				fallback: 'Every section is shown open, without an arrow',
				owlatHandled: true,
				canIEmailSlug: 'css-pseudo-class-checked',
				canIEmailDifferences: checkedToggleDifferences,
			},
			{
				feature: 'allowMultiple',
				description: 'Multiple sections open simultaneously',
				support: checkedToggleSupport,
				fallback: 'Every section is shown open',
				owlatHandled: true,
			},
		],
		properties: [
			{
				property: 'allowMultiple',
				description: 'Multiple sections open simultaneously',
				support: checkedToggleSupport,
				severity: 'info',
				recommendation: 'Only matters where sections can be toggled (Apple, iOS and Samsung Mail)',
				owlatHandled: true,
			},
			{
				property: 'initialExpanded',
				description: 'Initially expanded section index',
				support: checkedToggleSupport,
				severity: 'info',
				recommendation: 'Clients that cannot toggle sections show all of them open',
				owlatHandled: true,
			},
		],
	},

	validate({ block, content, ctx }) {
		const ic = content as unknown as Record<string, unknown>;

		// Shape
		checkShape(
			ic,
			[
				{
					field: 'sections',
					check: isArray,
					code: 'ACCORDION_SECTIONS_TYPE',
					message: 'sections must be an array',
				},
			],
			block.id,
			'accordion',
			ctx.issues
		);

		if (isArray(ic['sections'])) {
			for (let i = 0; i < (ic['sections'] as unknown[]).length; i++) {
				const section = (ic['sections'] as unknown[])[i];
				if (
					!isObject(section) ||
					!isString(section['id']) ||
					!isString(section['title']) ||
					!isArray(section['items'])
				) {
					ctx.issues.push({
						blockId: block.id,
						blockType: 'accordion',
						severity: 'error',
						code: 'ACCORDION_SECTION_SHAPE',
						message: `section ${i} must have id, title, and items`,
					});
				}
			}
		}

		// Semantic: the toggle is unavailable in Gmail
		ctx.issues.push({
			blockId: block.id,
			blockType: 'accordion',
			severity: 'info',
			code: 'GMAIL_FORM_ELEMENTS',
			message:
				'Accordion sections cannot be toggled in Gmail, which does not support :checked: every section is shown open',
		});

		// Recurse into section items
		for (const section of content.sections) {
			for (const item of section.items) {
				ctx.recurse(itemToBlock(item), ctx.depth + 1);
			}
		}
	},
};
