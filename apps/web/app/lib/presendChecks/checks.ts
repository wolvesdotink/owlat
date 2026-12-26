/**
 * The pre-send checks, assembled: everything the browser can judge from the
 * rendered HTML and the Blocks, plus what the server round trip found (links,
 * images, the MTA's content screening). Pure; `usePresendChecks` feeds it.
 *
 * Every new check reports `warning` at most. The only `blocking` item is the
 * refusal the send already makes today (`sending`), shown here so the list
 * says everything in one place.
 */
import type { EditorBlock } from '@owlat/shared';
import type { LocalizedText } from '~/utils/localizedText';
import { findBlockIdContaining } from './blockLocator';
import { darkContrastItems, lightContrastItems } from './contrast';
import { planImages, planLinks } from './links';
import { imageAltCheck, imageFormatCheck, imageLoadCheck, imageWidthCheck } from './imageChecks';
import type { PresendInput, PresendScan } from './input';
import { hasPostalAddress } from './postalAddress';
import { PRESEND_KEY as KEY, isProblem, probeReason, remoteUnavailable, verdict } from './remote';
import { scanHtml } from './scanHtml';
import { estimateDeliveredBytes, sizeVerdict, transactionalBytes } from './size';
import { conditionsCheck } from './conditions';
import { SUBJECT_MAX_CHARS, type PresendCheck, type PresendItem } from './types';

export function scanForPresend(
	html: string,
	promotionLink?: string,
	blocks: readonly EditorBlock[] = []
): PresendScan {
	const scanned = scanHtml(html);
	const itemAliases = blocks.flatMap(({ content }) =>
		content.repeat ? [content.repeat.itemAlias] : []
	);
	return {
		html: scanned,
		// First, so that the cap on probed links never drops it.
		links: planLinks(
			[...(promotionLink ? [{ href: promotionLink, text: '' }] : []), ...scanned.links],
			itemAliases
		),
		...(promotionLink ? { promotionLink } : {}),
		...planImages([
			...scanned.images.map((image) => image.src),
			...scanned.backgrounds,
			...scanned.srcsets,
		]),
	};
}

function sendingCheck(input: PresendInput): PresendCheck | null {
	if (input.blockedReason === undefined) return null;
	return input.blockedReason
		? {
				id: 'sending',
				category: 'sending',
				status: 'blocking',
				summary: input.blockedReason,
				items: [],
			}
		: {
				id: 'sending',
				category: 'sending',
				status: 'pass',
				summary: `${KEY}.sending.pass`,
				items: [],
			};
}

function sizeCheck({ transactional }: PresendInput, scan: PresendScan): PresendCheck {
	const size = transactional
		? sizeVerdict(
				transactionalBytes(scan.html.bytes, transactional.showUnsubscribe),
				transactional.showUnsubscribe
			)
		: sizeVerdict(estimateDeliveredBytes(scan.html));
	return {
		id: 'size',
		category: 'size',
		...size,
		items: [],
	};
}

function linksCheck(input: PresendInput, scan: PresendScan): PresendCheck {
	const { probes, notProbed } = scan.links;
	if (probes.size === 0) {
		return {
			id: 'links',
			category: 'links',
			status: 'pass',
			summary: notProbed > 0 ? `${KEY}.links.personalizedOnly` : `${KEY}.links.none`,
			items: [],
		};
	}
	const unavailable = remoteUnavailable('links', 'links', input.remote);
	if (unavailable || input.remote.status !== 'done') return unavailable!;

	const results = input.remote.result.links;
	const items = results
		.filter((result) => isProblem(result.status))
		.map((result) => {
			const href = probes.get(result.url) ?? result.url;
			const blockId = findBlockIdContaining(input.blocks, href);
			return {
				// No Block to show means the sender has to be told where the link is.
				label:
					!blockId && href === scan.promotionLink
						? { key: `${KEY}.links.promotion`, params: { url: href } }
						: href,
				reason: probeReason(result),
				blockId,
			};
		});
	const unverified =
		notProbed + results.filter((r) => r.status === 'unverified' || r.status === 'skipped').length;
	return {
		id: 'links',
		category: 'links',
		status: verdict('pass', items),
		summary:
			items.length > 0
				? { key: `${KEY}.links.broken`, params: { count: items.length } }
				: { key: `${KEY}.links.pass`, params: { count: results.length } },
		...(unverified > 0
			? { note: { key: `${KEY}.links.notChecked`, params: { count: unverified } } }
			: {}),
		items,
	};
}

function linkSyntaxCheck(input: PresendInput, scan: PresendScan): PresendCheck {
	const items = scan.links.malformed.map(({ href, reason }) => ({
		label: href || '—',
		reason,
		blockId: href ? findBlockIdContaining(input.blocks, href) : undefined,
	}));
	return {
		id: 'linkSyntax',
		category: 'links',
		status: verdict('pass', items),
		summary:
			items.length > 0
				? { key: `${KEY}.linkSyntax.found`, params: { count: items.length } }
				: `${KEY}.linkSyntax.pass`,
		items,
	};
}

function contrastCheck(id: 'contrastLight' | 'contrastDark', items: PresendItem[]): PresendCheck {
	return {
		id,
		category: 'accessibility',
		status: verdict('pass', items),
		summary:
			items.length > 0
				? { key: `${KEY}.${id}.found`, params: { count: items.length } }
				: `${KEY}.${id}.pass`,
		items,
	};
}

function screeningCheck(input: PresendInput, scan: PresendScan): PresendCheck {
	const unavailable = remoteUnavailable('screening', 'content', input.remote);
	if (unavailable || input.remote.status !== 'done') return unavailable!;
	const base: Pick<PresendCheck, 'id' | 'category' | 'items'> = {
		id: 'screening',
		category: 'content',
		items: [],
	};
	const screening = input.remote.result.screening;
	if (screening.status === 'too_large') {
		return { ...base, status: 'skipped', summary: `${KEY}.screening.tooLarge` };
	}
	if (screening.status !== 'ready') {
		return { ...base, status: 'skipped', summary: `${KEY}.screening.unavailable` };
	}
	const { verdict: result } = screening;
	if (!result.enabled) return { ...base, status: 'skipped', summary: `${KEY}.screening.disabled` };
	const spam = result.spam
		? { score: result.spam.score.toFixed(1), threshold: result.spam.threshold }
		: null;
	if (result.verdict === 'accept') {
		return {
			...base,
			status: 'pass',
			summary: spam
				? { key: `${KEY}.screening.passScored`, params: spam }
				: `${KEY}.screening.pass`,
		};
	}
	const items: PresendItem[] = [];
	if (result.reason === 'blocked_url' && result.blockedPattern) {
		const pattern = result.blockedPattern.toLowerCase();
		const link = scan.html.links.find((l) => l.href.toLowerCase().includes(pattern));
		if (link) {
			items.push({
				label: link.href,
				reason: { key: `${KEY}.reasons.blockedUrl`, params: { pattern: result.blockedPattern } },
				blockId: findBlockIdContaining(input.blocks, link.href),
			});
		}
	}
	const summary: LocalizedText =
		result.reason === 'content_too_large'
			? { key: `${KEY}.screening.rejectSize`, params: { limit: result.sizeLimitKb } }
			: result.reason === 'blocked_url'
				? {
						key: `${KEY}.screening.rejectBlockedUrl`,
						params: { pattern: result.blockedPattern ?? '' },
					}
				: result.reason === 'spam_score' && spam
					? { key: `${KEY}.screening.rejectSpam`, params: spam }
					: result.reason === 'empty_body'
						? `${KEY}.screening.rejectEmpty`
						: `${KEY}.screening.reject`;
	return { ...base, status: 'warning', summary, items };
}

function subjectCheck(input: PresendInput): PresendCheck {
	const subject = input.subject.trim();
	const items: PresendItem[] = [];
	if (!subject) items.push({ label: '—', reason: `${KEY}.reasons.subjectEmpty` });
	if (subject.length > SUBJECT_MAX_CHARS) {
		items.push({
			label: subject,
			reason: {
				key: `${KEY}.reasons.subjectLong`,
				params: { count: subject.length, max: SUBJECT_MAX_CHARS },
			},
		});
	}
	if (subject === subject.toUpperCase() && /\p{Lu}/u.test(subject) && subject.length > 3) {
		items.push({ label: subject, reason: `${KEY}.reasons.subjectAllCaps` });
	}
	return {
		id: 'subject',
		category: 'content',
		status: verdict('pass', items),
		summary: items.length > 0 ? `${KEY}.subject.found` : `${KEY}.subject.pass`,
		items,
	};
}

// The send path appends the unsubscribe footer to every campaign, whatever its
// audience (`delivery/worker.ts`), so this check states that rather than look
// for a link of the email's own.
function unsubscribeCheck(): PresendCheck {
	return {
		id: 'unsubscribe',
		category: 'compliance',
		status: 'pass',
		summary: `${KEY}.unsubscribe.footer`,
		items: [],
	};
}

/** Where the address the footer shows is set. */
const BRAND_KIT_ROUTE = '/dashboard/admin/instance/brand-kit';

// The send path puts the brand kit's postal address into the footer of every
// campaign (`@owlat/email-renderer/send-footer`). Without one, an address the
// author wrote into the email also satisfies the rule.
function postalAddressCheck(input: PresendInput, scan: PresendScan): PresendCheck {
	const base = { id: 'postalAddress', category: 'compliance' } as const;
	if (input.senderAddress) {
		return { ...base, status: 'pass', summary: `${KEY}.postalAddress.footer`, items: [] };
	}
	if (hasPostalAddress(scan.html.text)) {
		return { ...base, status: 'pass', summary: `${KEY}.postalAddress.pass`, items: [] };
	}
	return {
		...base,
		items: [],
		status: 'warning',
		summary: `${KEY}.postalAddress.missing`,
		action: { label: `${KEY}.postalAddress.setUp`, to: BRAND_KIT_ROUTE },
	};
}

/** Every check for one rendered email, in the order the panel lists them. */
export function buildPresendChecks(input: PresendInput, scan: PresendScan): PresendCheck[] {
	const sending = sendingCheck(input);
	const conditions = conditionsCheck(input);
	return [
		...(sending ? [sending] : []),
		sizeCheck(input, scan),
		linksCheck(input, scan),
		linkSyntaxCheck(input, scan),
		imageLoadCheck(input, scan),
		imageFormatCheck(input, scan),
		imageAltCheck(input, scan),
		imageWidthCheck(input, scan),
		contrastCheck('contrastLight', lightContrastItems(input.blocks, input.theme)),
		// The HTML decides, not the brand kit: a stored email keeps the setting it
		// was rendered with until it is saved again.
		...(scan.html.isLightOnly
			? []
			: [contrastCheck('contrastDark', darkContrastItems(input.blocks, input.theme))]),
		screeningCheck(input, scan),
		subjectCheck(input),
		...(conditions ? [conditions] : []),
		...(input.transactional ? [] : [unsubscribeCheck(), postalAddressCheck(input, scan)]),
	];
}

export interface PresendSummary {
	warnings: number;
	blocking: number;
	pending: number;
	/**
	 * Changes whenever the set of warnings does, or one of them changes what it
	 * says (near the clip limit becomes clipped, a spam score becomes a blocked
	 * link), so an acknowledgement goes stale with it. A changed number alone (a
	 * size, a count) does not.
	 */
	signature: string;
}

const summaryKey = (summary: LocalizedText) =>
	typeof summary === 'string' ? summary : summary.key;

export function summarizePresend(checks: readonly PresendCheck[]): PresendSummary {
	const warnings = checks.filter((check) => check.status === 'warning');
	return {
		warnings: warnings.length,
		blocking: checks.filter((check) => check.status === 'blocking').length,
		pending: checks.filter((check) => check.status === 'pending').length,
		signature: warnings
			.map(
				(check) =>
					`${check.id}:${summaryKey(check.summary)}:${check.items.map((item) => JSON.stringify(item.label)).join(',')}`
			)
			.join('|'),
	};
}
