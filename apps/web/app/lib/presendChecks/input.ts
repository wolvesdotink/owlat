/** What the pre-send checks are run on. */
import type { DEFAULT_THEME } from '@owlat/email-renderer';
import type { EditorBlock, EmailTheme } from '@owlat/shared';
import type { ImagePlan, LinkPlan } from './links';
import type { PresendRemote } from './remote';
import type { ScannedHtml } from './scanHtml';

/** What the email was rendered with: no key filled in that the renderer leaves out. */
export type RenderedTheme = typeof DEFAULT_THEME & EmailTheme;

export interface PresendInput {
	blocks: EditorBlock[];
	subject: string;
	theme: RenderedTheme;
	/**
	 * Set for a transactional email. It needs no unsubscribe link or postal
	 * address, and its send adds the footer alone, when `showUnsubscribe` says so.
	 */
	transactional?: { showUnsubscribe: boolean };
	/** The brand kit's postal address, which the send path adds to the footer. */
	senderAddress?: string;
	/** Review step only: why the send is refused today, `null` when it is not. */
	blockedReason?: string | null;
	remote: PresendRemote;
}

/** What the server round trip should be asked, derived from the same scan. */
export interface PresendScan extends ImagePlan {
	html: ScannedHtml;
	links: LinkPlan;
	/** The link of the picture in the campaign's Gmail promotion, which the HTML does not hold. */
	promotionLink?: string;
}
