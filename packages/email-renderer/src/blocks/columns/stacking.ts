import type { RenderContext } from '../../types';
import type { ColumnGeometry } from './geometry';

/**
 * The width in pixels below which a row of `width` stacks: its share of a
 * window at the breakpoint. Fixed padding around the row leaves it a little
 * less there, so it stacks slightly early, but a container may also be a
 * percentage of the email, where subtracting pixels would leave the columns
 * unstacked on a phone. Always less than the row has in the full email, or it
 * would stack on a desktop. `width` is rounded, so the real row can be a
 * fraction of a pixel narrower.
 */
export const stackThreshold = (
	width: number,
	ctx: Pick<RenderContext, 'breakpoint' | 'baseWidth'>
): number => Math.min(width - 1, Math.round((width * ctx.breakpoint) / ctx.baseWidth));

/** Far above 100% in a row narrower than `stackBelow`, far below zero in a wider one. */
const widthBelow = (stackBelow: number): string => `calc((${stackBelow}px - 100%)*999)`;

/**
 * The size of an inline-block column that stacks once its row is narrower than
 * `stackBelow`. It measures the row instead of the screen, because the Gmail
 * app with another provider's account, Gmail in a phone's browser and
 * Thunderbird follow no media query.
 *
 * `fullWidth` is the row without one gap. A stacked column leaves room for its
 * margin, which could make the email scroll sideways, and all of them do, so
 * they are equally wide.
 *
 * In a narrow row `max-width` cuts the `calc()` width to the full row, and in a
 * wide one `min-width` raises it to the column's share.
 *
 * A client that drops `calc()` keeps the plain declarations: the column is as
 * wide as in the full email, and the row wraps when the columns do not fit.
 * They must fit in the full email. Stacking by default and setting the widths
 * in a media query would fill a phone better, but GMX and Web.de drop both
 * `calc()` and the `<style>` element on desktops and would always stack. The
 * pixels are a maximum on a percentage, because a table grows to hold a width
 * in pixels, and one less than the column so rounding cannot wrap a full row.
 */
export const stackingSize = (
	{ width, widthPercent }: ColumnGeometry,
	stackBelow: number,
	fullWidth: string
): string =>
	`width:${fullWidth};width:${widthBelow(stackBelow)};min-width:${widthPercent};max-width:${width - 1}px;max-width:calc(${fullWidth});`;

export const rowClassName = (stackBelow: number): string => `owlat-cols-${stackBelow}`;

/**
 * Outlook.com and Yahoo drop `calc()` but follow media queries. Without this
 * rule their columns would wrap as soon as the email is not shown at its full
 * width, above the breakpoint too. The other clients get back the `calc()` the
 * rule overrides.
 */
export const sideBySideRule = (stackBelow: number, breakpoint: number): string =>
	`@media only screen and (min-width:${breakpoint + 1}px){.${rowClassName(stackBelow)} .owlat-col{width:0!important;width:${widthBelow(stackBelow)}!important}}`;
