/**
 * The content of the unsubscribe footer and of the view-in-browser link: what a
 * send adds to a finished email, and the editor's preview shows. It imports
 * nothing of the renderer but the preheader, so the send path can build the text
 * part without loading it. `sendSection.ts` lays the HTML out.
 *
 * Every marketing message carries it (campaigns of any audience, automation
 * email steps), and transactional mail carries it when its template opts in.
 * Gmail's and Yahoo's bulk-sender rules and CAN-SPAM ask for a visible opt-out
 * in the body on top of the RFC 8058 header pair, so the footer is rendered
 * into both the html and the text/plain part.
 *
 * The copy names no topic: the unsubscribe link is contact-scoped, so the same
 * footer is correct for a topic campaign, a computed segment and an automation.
 *
 * Above the links it carries the sender's postal address when the brand kit
 * holds one (CAN-SPAM asks for a valid postal address in commercial mail).
 *
 * The link labels, and the view-in-browser link's, follow the language the
 * body was rendered in, through the table below: a send renders inside Convex,
 * where the web app's i18n catalogs are not available. The table is keyed by
 * the primary language subtag, so one entry serves every region (`pt` reads
 * right in Portugal and Brazil, `de` in Austria). A language the table lacks
 * falls back to English.
 *
 * The anchors carry `data-no-track`, so link wrapping leaves them alone. An
 * opt-out must keep working when the tracking host does not, must not count
 * as a campaign click, and its contact token must not end up in click records
 * or `email.clicked` webhooks.
 */

import { brandFooterTextHtml, POSTAL_ADDRESS_BLOCK_ATTRIBUTE } from '@owlat/shared/brandKitBlocks';
import { escapeHtml, htmlToPlainText } from '@owlat/shared/html';
import { withoutMobileOnlyHtml } from './preheader';

export interface FooterUrls {
	unsubscribeUrl: string;
	preferenceUrl: string;
}

export interface FooterContent extends FooterUrls {
	/** The language the message body is in (`de`, `de-AT`, `en`, ...). */
	language?: string;
	/** The sender's company name and postal address, one line per line. */
	senderAddress?: string;
}

type FooterLanguage = 'en' | 'de' | 'fr' | 'es' | 'it' | 'nl' | 'pt';

interface FooterCopy {
	/** The language of these labels, which is not the body's when the table lacks that. */
	language: FooterLanguage;
	managePreferences: string;
	unsubscribe: string;
	viewInBrowser: string;
}

const FOOTER_COPY: Record<FooterLanguage, Omit<FooterCopy, 'language'>> = {
	en: {
		managePreferences: 'Manage Preferences',
		unsubscribe: 'Unsubscribe',
		viewInBrowser: 'View in browser',
	},
	de: {
		managePreferences: 'Einstellungen verwalten',
		unsubscribe: 'Abmelden',
		viewInBrowser: 'Im Browser ansehen',
	},
	fr: {
		managePreferences: 'Gérer mes préférences',
		unsubscribe: 'Se désabonner',
		viewInBrowser: 'Voir dans le navigateur',
	},
	es: {
		managePreferences: 'Gestionar preferencias',
		unsubscribe: 'Darse de baja',
		viewInBrowser: 'Ver en el navegador',
	},
	it: {
		managePreferences: 'Gestisci preferenze',
		unsubscribe: 'Annulla iscrizione',
		viewInBrowser: 'Visualizza nel browser',
	},
	nl: {
		managePreferences: 'Voorkeuren beheren',
		unsubscribe: 'Uitschrijven',
		viewInBrowser: 'Bekijk in browser',
	},
	// Worded to read right in both Portugal and Brazil, which name "manage"
	// differently (gerir, gerenciar).
	pt: {
		managePreferences: 'Alterar preferências',
		unsubscribe: 'Cancelar inscrição',
		viewInBrowser: 'Ver no navegador',
	},
};

/**
 * The labels for a body language. Own keys only, so a language tag that names
 * an `Object.prototype` member (`constructor`) falls back to English too.
 */
function footerCopy(language: string | undefined): FooterCopy {
	const primary = language?.trim().toLowerCase().split(/[-_]/)[0];
	const known =
		primary && Object.prototype.hasOwnProperty.call(FOOTER_COPY, primary)
			? (primary as FooterLanguage)
			: 'en';
	return { language: known, ...FOOTER_COPY[known] };
}

function addressLines(senderAddress: string | undefined): string[] {
	return (senderAddress ?? '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

// `lang` on the link: the sections sit outside the content that declares the
// email's language, and the postal address next to the links may be in another.
const linkHtml = (url: string, label: string, language: string, color: string): string =>
	`<a href="${url}" lang="${language}" data-no-track style="color:${color};text-decoration:underline">${label}</a>`;

/**
 * The view-in-browser link the top of a campaign carries, labelled like the
 * footer. `color` is the text colour of the section it is shown in, set on the
 * link itself because the email's own link colour would win otherwise.
 */
export function viewInBrowserHtml(
	url: string,
	language: string | undefined,
	color: string
): string {
	const copy = footerCopy(language);
	return linkHtml(url, copy.viewInBrowser, copy.language, color);
}

/** The footer's content, for the section `renderFooterSection` lays out. */
export function footerHtml(
	{ unsubscribeUrl, preferenceUrl, language, senderAddress }: FooterContent,
	color: string
): string {
	const copy = footerCopy(language);
	const lines = addressLines(senderAddress);
	const address =
		lines.length > 0 ? `<p style="margin:0 0 8px">${lines.map(escapeHtml).join('<br>')}</p>` : '';
	const links = [
		linkHtml(preferenceUrl, copy.managePreferences, copy.language, color),
		linkHtml(unsubscribeUrl, copy.unsubscribe, copy.language, color),
	];
	return `${address}<p style="margin:0">${links.join(' &nbsp;&middot;&nbsp; ')}</p>`;
}

export function footerText({
	unsubscribeUrl,
	preferenceUrl,
	language,
	senderAddress,
}: FooterContent): string {
	const copy = footerCopy(language);
	const lines = addressLines(senderAddress);
	const links = `${copy.managePreferences}: ${preferenceUrl}\n${copy.unsubscribe}: ${unsubscribeUrl}`;
	return lines.length > 0 ? `${lines.join('\n')}\n\n${links}` : links;
}

/**
 * A rendered element carrying the postal-address marker. Anchored on a tag so
 * the attribute name written as text in the body does not count. Authors cannot
 * set the attribute themselves: the text and raw-HTML sanitizers drop it, so
 * only the renderer's brand kit footer block emits it.
 */
const POSTAL_ADDRESS_BLOCK_RE = new RegExp(
	`<[a-z][^>]*\\s${POSTAL_ADDRESS_BLOCK_ATTRIBUTE}(?=[\\s=/>])`,
	'i'
);

/**
 * Whether the body holds a brand kit footer block saved before the block
 * carried the marker: an element whose whole content is the html the builder
 * inserts for this sender's name and address, byte for byte. The sender
 * address is `name\naddress` or the address alone, so both shapes are tried.
 * A block whose address was edited, or that shows an older address, does not
 * match, and the footer prints the address as before.
 */
function printsUnmarkedFooterBlock(html: string, senderAddress: string | undefined): boolean {
	if (!senderAddress) return false;
	const newline = senderAddress.indexOf('\n');
	const shapes = [brandFooterTextHtml('', senderAddress)];
	if (newline > 0) {
		shapes.push(
			brandFooterTextHtml(senderAddress.slice(0, newline), senderAddress.slice(newline + 1))
		);
	}
	const body = renderedSpelling(html);
	return shapes.some((shape) => body.includes(`>${renderedSpelling(shape)}</`));
}

/**
 * The renderer's sanitizer re-serializes a text block: `<br>` comes out as
 * `<br />`, and the quotes the builder escaped come out as plain characters
 * (only `&`, `<` and `>` stay escaped in text). Both sides are brought to that
 * spelling before they are compared; nothing else is normalized.
 */
function renderedSpelling(html: string): string {
	return html
		.replace(/<br\s*\/?>/gi, '<br>')
		.replace(/&#39;|&#x27;|&apos;/gi, "'")
		.replace(/&quot;|&#34;/gi, '"');
}

/**
 * Whether a body already prints every line of the sender's address, so the
 * footer can keep only its two links. The html part counts only with the brand
 * kit footer block's marker AND the lines still in it: an author who edited the
 * address out of the block keeps the flag, not the address. Exact lines, not a
 * guess at what looks like an address. Seed shadow copies go through here too
 * and stay identical to the mail they mirror.
 */
export function textPrintsAddress(body: string, senderAddress: string | undefined): boolean {
	const lines = addressLines(senderAddress);
	// Runs of spaces, tabs and no-break spaces count as one space.
	const spaced = (text: string) => text.replace(/[^\S\n]+/g, ' ');
	const text = spaced(body);
	return lines.length > 0 && lines.every((line) => text.includes(spaced(line)));
}

/** {@link textPrintsAddress} for the html part. */
export function htmlPrintsAddress(html: string, senderAddress: string | undefined): boolean {
	// Compared on the rendered text, so bold or a link inside an address line
	// still counts as printing it. One only phones show does not count.
	const shown = withoutMobileOnlyHtml(html);
	return (
		(POSTAL_ADDRESS_BLOCK_RE.test(shown) &&
			textPrintsAddress(htmlToPlainText(shown, { preserveBreaks: true }), senderAddress)) ||
		printsUnmarkedFooterBlock(shown, senderAddress)
	);
}
