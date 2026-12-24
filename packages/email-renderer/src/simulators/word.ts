/**
 * Outlook on Windows for a browser: the markup its conditional comments give
 * Word, and the VML shapes Owlat draws in it as HTML of the same size and look.
 */

/** Settings for Word, such as the pixel density. */
const OFFICE_XML = /<xml>[\s\S]*?<\/xml>/g;

const CONDITION = /<!--\[if ([^\]]*)\]>(<!-->)?/g;

/** Whether a conditional comment is for Outlook on Windows, versions 2007 and later. */
export const appliesToWord = (condition: string): boolean =>
	/\bmso\b/i.test(condition) && !/!\s*\(?\s*mso/i.test(condition);

/** `html` as Word reads it: its conditional comments opened, the others' left out. */
export const resolveConditionals = (html: string): string => {
	const out: string[] = [];
	let at = 0;
	CONDITION.lastIndex = 0;
	for (let open = CONDITION.exec(html); open; open = CONDITION.exec(html)) {
		const start = open.index + open[0].length;
		const revealed = open[2] !== undefined;
		const endMark = revealed ? '<!--<![endif]-->' : '<![endif]-->';
		const end = html.indexOf(endMark, start);
		if (end === -1) break;
		out.push(html.slice(at, open.index));
		if (appliesToWord(open[1]!)) out.push(html.slice(start, end).replace(OFFICE_XML, ''));
		at = end + endMark.length;
		CONDITION.lastIndex = at;
	}
	out.push(html.slice(at));
	return out.join('');
};

const attribute = (attributes: string, name: string): string | undefined =>
	new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1];

const styleValue = (style: string, name: string): string | undefined =>
	new RegExp(`(?:^|;)\\s*${name}\\s*:([^;]*)`).exec(style)?.[1]?.trim();

/** The CSS background of a shape and its `v:fill`. */
const background = (shape: string, fill: string): string => {
	const color = attribute(fill, 'color') ?? attribute(shape, 'fillcolor');
	const image = attribute(fill, 'src');
	const second = attribute(fill, 'color2');
	if (attribute(shape, 'filled') === 'false') return '';
	if (image) {
		return `background:${color ?? 'transparent'} url('${image.replace(/&#39;|'/g, '%27')}') center/cover no-repeat;`;
	}
	if (second) {
		// VML counts its angle counterclockwise, CSS clockwise.
		const angle = (360 - Number(attribute(fill, 'angle') ?? 0)) % 360;
		return `background:linear-gradient(${angle}deg,${color},${second});`;
	}
	return color ? `background:${color};` : '';
};

const SHAPE =
	/<v:(roundrect|rect|oval|shape|group)\b([^>]*?)\/?>(?:\s*<v:fill\b([^>]*?)\/?>)?|<\/v:(roundrect|rect|oval|shape|group)>|<\/?(?:v|w|o):[\w-]+[^>]*>/g;

/**
 * Shapes hold tables and paragraphs, so they become tables themselves. The
 * separate borders keep the radius, which a collapsed table does not draw.
 */
const boxOpen = (style: string): string =>
	`<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="border-collapse:separate!important"><tr><td style="padding:0;box-sizing:border-box;${style}">`;
const BOX_CLOSE = '</td></tr></table>';

export const drawVml = (html: string): string => {
	/** Shapes inside a `v:group` lie on top of each other, as empty layers. */
	let inGroup = false;
	return html.replace(
		SHAPE,
		(tag: string, open?: string, shape = '', fill = '', close?: string): string => {
			if (close === 'group') {
				inGroup = false;
				return '</div>';
			}
			if (close) return inGroup ? '' : BOX_CLOSE;
			if (!open) return '';
			const style = attribute(shape, 'style') ?? '';
			const width = styleValue(style, 'width') ?? 'auto';
			const height = styleValue(style, 'height') ?? 'auto';
			const size = `width:${width};height:${height};`;
			if (open === 'group') {
				inGroup = true;
				return `<div style="position:relative;${size}">`;
			}
			const paint = background(shape, fill);
			if (inGroup) {
				const opacity = attribute(fill, 'opacity');
				const form =
					open === 'oval'
						? 'border-radius:50%;'
						: open === 'shape'
							? 'clip-path:polygon(0 0,100% 50%,0 100%);'
							: '';
				return `<div style="position:absolute;left:${styleValue(style, 'left') ?? 0};top:${styleValue(style, 'top') ?? 0};${size}${form}${opacity ? `opacity:${opacity};` : ''}${paint}"></div>`;
			}
			const stroke = attribute(shape, 'strokeweight');
			const arc = parseFloat(attribute(shape, 'arcsize') ?? '0');
			const radius = (Math.min(parseFloat(width), parseFloat(height)) * arc) / 100;
			const middle = styleValue(style, 'v-text-anchor') === 'middle';
			const box = boxOpen(
				[
					size,
					middle ? 'text-align:center;vertical-align:middle;' : 'vertical-align:top;',
					radius > 0 ? `border-radius:${Math.round(radius)}px;` : '',
					stroke ? `border:${stroke} solid ${attribute(shape, 'strokecolor') ?? '#000'};` : '',
					paint,
				].join('')
			);
			return tag.endsWith('/>') && !fill ? box + BOX_CLOSE : box;
		}
	);
};
