/**
 * Which sender a "never goes to Spam" rule may name.
 *
 * The rule lifts a spam verdict, so it has to name one exact address or one
 * exact domain. A substring or a regular expression does not: "contains
 * @shop.com" also matches `x@shop.com.evil.example`. A domain where anyone can
 * get a mailbox is refused as a whole, since a message proven to come from it
 * says nothing about who wrote it.
 *
 * Shared by the server, which checks a filter on save and again on use, and by
 * the filter editor, which says why a rule cannot be saved.
 */

import { isFreemailDomain } from './freemailDomains';
import { normalizeDomain } from './utils/normalizeDomain';

/** The part of a mail filter the check reads. */
export interface SenderTrustFilter {
	matchType?: 'all' | 'any' | undefined;
	conditions: ReadonlyArray<{ field: string; op: string; value?: string | undefined }>;
}

const LABEL = /^[a-z0-9_-]{1,63}$/;

function isDomainName(domain: string): boolean {
	const labels = domain.split('.');
	return labels.length > 1 && domain.length <= 253 && labels.every((label) => LABEL.test(label));
}

/** The domain a condition names, with or without a leading `@`, in one spelling. */
export function senderDomainOf(value: string | undefined): string {
	return normalizeDomain((value ?? '').trim().replace(/^@/, ''));
}

/** `value` as a domain that may be trusted as a whole, or null. */
export function trustableDomain(value: string | undefined): string | null {
	const domain = senderDomainOf(value);
	if (!isDomainName(domain)) return null;
	// A name below a shared mailbox domain is the provider's too.
	const labels = domain.split('.');
	const isShared = labels.some((_label, index) => isFreemailDomain(labels.slice(index).join('.')));
	return isShared ? null : domain;
}

/** `value` as one complete sender address, or null. */
export function trustableAddress(value: string | undefined): string | null {
	const address = (value ?? '').trim().toLowerCase();
	const parts = address.split('@');
	if (parts.length !== 2 || !parts[0] || /[\s<>,;]/.test(address)) return null;
	return isDomainName(normalizeDomain(parts[1])) ? address : null;
}

function namesSender(condition: SenderTrustFilter['conditions'][number]): boolean {
	if (condition.field !== 'from') return false;
	if (condition.op === 'equals') return trustableAddress(condition.value) !== null;
	return condition.op === 'domainIs' && trustableDomain(condition.value) !== null;
}

/**
 * Whether every message the filter matches comes from a sender it names. With
 * "any", each condition has to name one, because each can match alone.
 */
export function namesTrustableSender(filter: SenderTrustFilter): boolean {
	if (filter.conditions.length === 0) return false;
	return filter.matchType === 'any'
		? filter.conditions.every(namesSender)
		: filter.conditions.some(namesSender);
}
