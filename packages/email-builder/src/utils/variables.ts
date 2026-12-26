import { escapeHtml } from '@owlat/shared/html';
import {
	containsTemplateVariable,
	extractTemplateVariableNames,
	replaceTemplateVariables,
} from '@owlat/shared/templateVariables';
import { repeatItemTokens, type RepeatItemScope } from '@owlat/shared/sendRegions';
import { urlValueEncoder } from '@owlat/shared/urlVariables';

/**
 * Variable detection utilities for template variables (e.g., {{variableName}}).
 *
 * The GRAMMAR lives in `@owlat/shared/templateVariables` — one definition
 * shared with the send path's personalization pass and the Postbox composer's
 * snippets, rather than a regex copied per call site. What stays here is this
 * surface's POLICY: what a token becomes when nobody supplied a value.
 */

/** Check if a string contains one or more template variables */
export function containsVariable(value: string | undefined | null): boolean {
	return containsTemplateVariable(value);
}

/** Extract the variable name from a simple {{variableName}} string */
export function extractVariableName(value: string | undefined | null): string | null {
	return extractTemplateVariableNames(value)[0] ?? null;
}

/** Extract all variable names from a string */
export function extractVariableNames(value: string | undefined | null): string[] {
	return extractTemplateVariableNames(value);
}

/**
 * Realistic sample values for common contact fields, keyed by the variable
 * name normalized to lowercase alphanumerics (so `firstName`, `first_name`,
 * and `FIRST-NAME` all resolve to the same sample).
 */
const SAMPLE_VALUES: Record<string, string> = {
	firstname: 'Alex',
	lastname: 'Smith',
	name: 'Alex Smith',
	fullname: 'Alex Smith',
	email: 'alex@example.com',
	emailaddress: 'alex@example.com',
	company: 'Acme Inc.',
	companyname: 'Acme Inc.',
	phone: '+1 555 0100',
	phonenumber: '+1 555 0100',
};

const sampleKey = (key: string): string => key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

/** What a preview writes for a common contact field nobody gave a value for. */
export const sampleValue = (key: string): string | undefined => SAMPLE_VALUES[sampleKey(key)];

/** `first_name` / `firstName` → "First name" */
function humanizeVariableKey(key: string): string {
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.split(/[_\-\s]+/)
		.filter(Boolean)
		.map((w) => w.toLowerCase());
	if (words.length === 0) return key;
	const sentence = words.join(' ');
	return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export interface FillPreviewVariablesOptions {
	/** User-provided values (from the preview's Variable Values panel) */
	values?: Record<string, string>;
	/** Display labels per variable key, used as a default before humanizing */
	labels?: Record<string, string>;
	/**
	 * What the content is, as in the send's escape policy. `html` escapes the
	 * values and finds tokens inside escaped attributes. `html` and `text` are
	 * bodies, whose links get their values percent-encoded. A `line` (default),
	 * such as the subject, takes the values as they are.
	 */
	output?: 'html' | 'text' | 'line';
	/** The repeat's entry, when the content is one repetition of a repeated Block. */
	item?: RepeatItemScope;
}

/**
 * The entry's tokens (`{{item.name}}`) written as ordinary ones, with the text
 * each stands for. They then go through the one pass over the content's tokens,
 * which `urlValueEncoder` needs, and an entry's value is not read for tokens.
 */
function withPlainItemTokens(content: string, item: RepeatItemScope, html: boolean) {
	const texts = new Map<string, string>();
	let out = '';
	let last = 0;
	for (const token of repeatItemTokens(content, item, { html })) {
		const name = `__repeat_item_${texts.size}`;
		texts.set(name, token.text);
		out += `${content.slice(last, token.start)}{{${name}}}`;
		last = token.end;
	}
	return { content: out + content.slice(last), texts };
}

/**
 * Preview-only variable substitution. Fills `{{var}}` / `{{var|'fallback'}}`
 * tokens so the preview shows real content instead of raw tokens. Resolution
 * order per token: user-provided value → inline fallback → sample value for
 * common contact fields → variable label → humanized key.
 *
 * Send-time substitution is a separate, per-recipient pass on the backend
 * (`delivery/sendComposition/personalization.ts`) — this mirrors its token
 * regex, HTML-escape policy and encoding inside links but intentionally never produces an empty
 * string for a missing variable, so previews stay readable. A field that a
 * repeat's entry lacks is empty, as in the send: the example list is complete.
 */
export function fillPreviewVariables(
	source: string,
	options: FillPreviewVariablesOptions = {}
): string {
	const { values = {}, labels = {}, output = 'line' } = options;
	const html = output === 'html';
	const { content, texts } = options.item
		? withPlainItemTokens(source, options.item, html)
		: { content: source, texts: undefined };
	const encode = output === 'line' ? null : urlValueEncoder(content, { html });

	return replaceTemplateVariables(
		content,
		(key, fallback, token) => {
			// Never null: a preview that leaves raw tokens standing is unreadable,
			// which is the whole difference between this and the send-time pass.
			const value = String(
				texts?.get(key) ??
					(values[key] || (fallback ?? sampleValue(key) ?? labels[key] ?? humanizeVariableKey(key)))
			);
			return encode ? encode(value, token) : value;
		},
		// Escaped output is rendered HTML, read with the HTML form of the grammar
		// so a token inside an escaped attribute resolves too.
		{ escape: html ? escapeHtml : undefined, html }
	);
}
