/**
 * Block module: menu.
 *
 * Horizontal nav links rendered as a single-row table for client
 * compatibility. `hamburgerOnMobile` adds a hidden toggle in front of that same
 * table; on a phone the head CSS closes the menu behind it and stacks the
 * links once it is open. Clients without the CSS show the plain row.
 *
 * Root placement only — the historical `renderColumnItem` switch did not
 * accept menu blocks.
 */

import { fullSupport, type MenuBlockContent } from '@owlat/shared';
import type { BlockModule, Placement } from '../_module';
import type { RenderContext } from '../../types';
import { escapeHtml, escapeAttr, escapeCss, sanitizeUrl } from '../../sanitize';
import { transformUrl } from '../../helpers/linkTransform';
import {
	addInteractiveRules,
	checkedToggleDifferences,
	checkedToggleSupport,
	hideFromOutlook,
} from '../../helpers/interactive';
import { px } from '../../helpers/padding';
import { checkShape, isString, isArray, isObject, isOneOf } from '../../helpers/validation';

const MENU_ALIGNS = ['left', 'center', 'right'] as const;

const GATE = '.owlat-menu-gate:checked~';
const OPEN = '.owlat-menu-toggle:checked~.owlat-menu-nav';

const HAMBURGER_RULES =
	`${GATE}.owlat-menu-icon{display:block!important;cursor:pointer}` +
	`${GATE}.owlat-menu-nav{display:none}` +
	`${OPEN}{display:block}` +
	`${OPEN} table{width:100%}` +
	`${OPEN} td{display:block;padding:0!important;border-bottom:1px solid #eee}` +
	`${OPEN} .owlat-menu-sep{display:none}` +
	`${OPEN} a{display:block;padding:10px 16px}`;

/**
 * The inner menu HTML. Exported because the legacy unit suite asserts on its
 * output directly.
 */
export const renderMenuContent = (
	content: MenuBlockContent,
	ctx: RenderContext,
	blockId: string
): string => {
	if (!content.items || content.items.length === 0) return '';

	const fontSize = px(content.fontSize, 0) || 14;
	const fontFamily = escapeCss(content.fontFamily || ctx.theme.fontFamily);
	const fontWeight = px(content.fontWeight, 0) || 400;
	const textColor = escapeCss(content.textColor || ctx.theme.bodyTextColor || '#333333');
	const textTransform =
		content.textTransform && content.textTransform !== 'none'
			? `text-transform:${escapeCss(content.textTransform)};`
			: '';
	const separator = content.separator || '';
	const separatorColor = content.separatorColor || '#999999';
	const itemSpacing = px(content.itemSpacing, 16);
	const align = escapeAttr(content.align);
	const halfSpacing = Math.floor(itemSpacing / 2);

	const linkStyle = `color:${textColor};text-decoration:none;font-size:${fontSize}px;font-family:${fontFamily};font-weight:${fontWeight};${textTransform}`;

	const separatorClass = content.hamburgerOnMobile ? ' class="owlat-menu-sep"' : '';

	const cells = content.items
		.map((item, idx) => {
			const parts: string[] = [];
			if (idx > 0 && separator) {
				parts.push(
					`<td${separatorClass} style="padding:0 ${halfSpacing}px;color:${escapeCss(separatorColor)};font-size:${fontSize}px;font-family:${fontFamily}">${escapeHtml(separator)}</td>`
				);
			}
			const paddingStyle = `padding:0 ${halfSpacing}px`;
			const safeUrl = escapeAttr(sanitizeUrl(item.url));
			parts.push(
				`<td style="${paddingStyle}"><a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="${linkStyle}">${escapeHtml(item.label)}</a></td>`
			);
			return parts.join('');
		})
		.join('');

	const menu = `<table cellpadding="0" cellspacing="0" border="0" role="presentation" align="${align}"><tr>${cells}</tr></table>`;

	if (!content.hamburgerOnMobile) {
		return menu;
	}

	addInteractiveRules(ctx, HAMBURGER_RULES, ctx.breakpoint);

	const toggleId = `owlat-menu-${escapeAttr(blockId)}`;
	const toggle = hideFromOutlook(
		`<input type="checkbox" class="owlat-menu-gate" style="display:none" checked />` +
			`<input type="checkbox" id="${toggleId}" class="owlat-menu-toggle" style="display:none" />` +
			`<label for="${toggleId}" class="owlat-menu-icon" style="display:none;text-align:${align};font-size:24px;line-height:1;color:${textColor}">&#9776;</label>`
	);

	return `${toggle}<div class="owlat-menu-nav">${menu}</div>`;
};

export const menuModule: BlockModule<'menu'> = {
	type: 'menu',
	placements: ['root'] as readonly Placement[],

	isEmpty(content) {
		return !content.items || content.items.length === 0;
	},

	preflight({ content, ctx }) {
		if (content.hamburgerOnMobile) {
			ctx.warnings.push(
				'Menu with hamburgerOnMobile folds behind a hamburger only on phones in iOS Mail and Samsung Mail. Other clients, Gmail and Outlook among them, show the normal menu row.'
			);
		}
	},

	html({ block, content, ctx }) {
		const transformed = ctx.linkTransform
			? {
					...content,
					items: content.items.map((item) => ({
						...item,
						url: transformUrl(item.url, 'menu', block.id, ctx),
					})),
				}
			: content;
		return renderMenuContent(transformed, ctx, block.id);
	},

	plaintext({ content }) {
		return content.items.map((item) => `${item.label}: ${item.url}`).join(' | ');
	},

	amp({ content }) {
		// AMP4Email has no `:checked` hamburger toggle, so we render the static
		// horizontal nav row (a plain table of links — already AMP-valid) and
		// drop the mobile hamburger affordance.
		if (!content.items || content.items.length === 0) return '';

		const fontSize = px(content.fontSize, 0) || 14;
		const fontWeight = px(content.fontWeight, 0) || 400;
		const textColor = content.textColor || '#333333';
		const separator = content.separator || '';
		const separatorColor = content.separatorColor || '#999999';
		const itemSpacing = px(content.itemSpacing, 16);
		const halfSpacing = Math.floor(itemSpacing / 2);
		const linkStyle = `color:${escapeAttr(textColor)};text-decoration:none;font-size:${fontSize}px;font-weight:${fontWeight}`;

		const cells = content.items
			.map((item, idx) => {
				const parts: string[] = [];
				if (idx > 0 && separator) {
					parts.push(
						`<td style="padding:0 ${halfSpacing}px;color:${escapeAttr(separatorColor)};font-size:${fontSize}px">${escapeHtml(separator)}</td>`
					);
				}
				const safeUrl = escapeAttr(sanitizeUrl(item.url));
				parts.push(
					`<td style="padding:0 ${halfSpacing}px"><a href="${safeUrl}" style="${linkStyle}">${escapeHtml(item.label)}</a></td>`
				);
				return parts.join('');
			})
			.join('');

		return `<table cellpadding="0" cellspacing="0" border="0" role="presentation" align="${escapeAttr(content.align)}"><tr>${cells}</tr></table>`;
	},

	createDefault() {
		return {
			items: [
				{ label: 'Home', url: '#' },
				{ label: 'About', url: '#' },
				{ label: 'Contact', url: '#' },
			],
			align: 'center',
			fontSize: 14,
			textColor: '#374151',
			separator: '|',
			separatorColor: '#cccccc',
		};
	},

	compatibility: {
		features: [
			{
				feature: 'Horizontal navigation',
				description: 'Horizontal menu links',
				support: fullSupport,
				canIEmailSlug: 'html-table',
				fallback: 'Menu uses table-based horizontal layout with anchor links',
				owlatHandled: true,
			},
			{
				feature: 'Hamburger on mobile',
				description: 'CSS-only hamburger toggle with vertical mobile nav using :checked pattern',
				support: checkedToggleSupport,
				fallback: 'The normal horizontal menu is shown, without a hamburger',
				owlatHandled: true,
				canIEmailSlug: 'css-pseudo-class-checked',
				canIEmailDifferences: checkedToggleDifferences,
			},
			{
				feature: 'Separator character',
				description: 'Custom separator between menu items',
				support: fullSupport,
				fallback: 'N/A — supported everywhere',
				owlatHandled: false,
			},
		],
		properties: [
			{
				property: 'hamburgerOnMobile',
				description: 'Hamburger toggle on mobile',
				support: checkedToggleSupport,
				severity: 'info',
				recommendation:
					'Keep the menu short enough for a phone: clients without the toggle show the normal row',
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
					field: 'items',
					check: isArray,
					code: 'MENU_ITEMS_TYPE',
					message: 'items must be an array',
				},
				{
					field: 'align',
					check: (v) => isOneOf(v, MENU_ALIGNS),
					code: 'MENU_ALIGN_INVALID',
					message: 'align must be left, center, or right',
				},
			],
			block.id,
			'menu',
			ctx.issues
		);

		if (isArray(ic['items'])) {
			for (let i = 0; i < (ic['items'] as unknown[]).length; i++) {
				const item = (ic['items'] as unknown[])[i];
				if (!isObject(item) || !isString(item['label']) || !isString(item['url'])) {
					ctx.issues.push({
						blockId: block.id,
						blockType: 'menu',
						severity: 'error',
						code: 'MENU_ITEM_SHAPE',
						message: `menu item ${i} must have label and url strings`,
					});
				}
			}
		}

		// Semantic
		if (content.hamburgerOnMobile) {
			ctx.issues.push({
				blockId: block.id,
				blockType: 'menu',
				severity: 'info',
				code: 'GMAIL_FORM_ELEMENTS',
				message:
					'The hamburger menu does not work in Gmail, which does not support :checked: the normal menu row is shown',
			});
		}
	},
};
