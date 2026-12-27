import { describe, it, expect } from 'vitest';
import { composeForSend } from '../index';
import { isAutomatedMail } from '../../../lib/inboundClassification';
import type { Id } from '../../../_generated/dataModel';
import { renderEmailHtml, renderPlainText } from '@owlat/email-renderer';
import { DEFAULT_BRAND_KIT_DESIGN, senderPostalAddress } from '@owlat/shared/brandKit';
import { brandFooterBlocks } from '@owlat/shared/brandKitBlocks';
import { transformHtml } from '../transform';
import { CONDITION_REGION_END, conditionRegionStart } from '@owlat/shared/sendRegions';

const CONTACT_ID = 'contact1' as Id<'contacts'>;
const SEND_ID = 'send1' as Id<'emailSends'>;
const CAMPAIGN_ID = 'campaign42' as Id<'campaigns'>;
const ORG_ID = 'org_abc123';

// Gmail FBL Feedback-ID shape: four colon-separated fields, SenderId last.
const FEEDBACK_ID_RE = /^[^:]+:[^:]+:[^:]+:[^:]+$/;

// Parse a Feedback-ID header into its four fields. Asserts the header exists
// and has exactly four segments so the rest of each test can index safely.
function feedbackFields(headers: Record<string, string>): [string, string, string, string] {
	const value = headers['Feedback-ID'];
	expect(value).toBeDefined();
	const parts = value!.split(':');
	expect(parts).toHaveLength(4);
	return [parts[0] ?? '', parts[1] ?? '', parts[2] ?? '', parts[3] ?? ''];
}

describe('composeForSend — campaign', () => {
	const baseContactInfo = {
		contactId: CONTACT_ID,
		email: 'jane@example.com',
		firstName: 'Jane',
		lastName: 'Doe',
	};

	const baseTemplate = {
		subject: 'Hi {{firstName}}',
		htmlContent: "<p>Hello {{firstName}} from {{company|'Owlat'}}</p>",
	};

	it('topic audience: full envelope with footer + List-Unsubscribe + tracking', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'topic',
			emailSendId: SEND_ID,
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
			listUnsubscribeHeader: {
				listUnsubscribe: '<https://convex.example/unsub/abc>',
				listUnsubscribePost: 'List-Unsubscribe=One-Click',
			},
			trackingBaseUrl: 'https://track.example.com',
			viewInBrowserUrl: 'https://site.example/archive?token=a',
		});

		expect(composed.subject).toBe('Hi Jane');
		expect(composed.html).toBe('<p>Hello Jane from Owlat</p>');
		expect(composed.headers).toEqual({
			Precedence: 'bulk',
			'Auto-Submitted': 'auto-generated',
			'List-Unsubscribe': '<https://convex.example/unsub/abc>',
			'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		});
		expect(composed.attachmentRefs).toEqual([]);
		expect(composed.transformConfig).toEqual({
			viewInBrowserUrl: 'https://site.example/archive?token=a',
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
			trackingPixelUrl: 'https://track.example.com/t/o/send1',
			trackedLinkBase: { siteUrl: 'https://track.example.com', emailSendId: SEND_ID },
		});
	});

	it('keeps every built-in name when the contact info leaves it out', () => {
		const { subject, html } = composeForSend({
			kind: 'campaign',
			template: {
				subject: '[{{lastName}}] {{contactId}}',
				htmlContent: '<a href="{{unsubscribe_link}}">out</a>',
			},
			contactInfo: {
				contactId: CONTACT_ID,
				email: 'jane@example.com',
				properties: [
					{ key: 'lastName', value: 'Mallory' },
					{ key: 'contactId', value: 'C-17' },
					{ key: 'unsubscribe_link', value: 'https://evil.example' },
				],
			},
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
		});
		expect(subject).toBe('[] C-17');
		expect(html).toContain('href="https://site.example/unsubscribe?token=u"');
	});

	it('fills custom properties escaped for each part, and never over a built-in name', () => {
		const { subject, html, text } = composeForSend({
			kind: 'campaign',
			template: {
				subject: '{{company}} {{firstName}}',
				htmlContent:
					'<p>{{company}} {{firstName}}</p><a href="https://x.example/?c={{company}}">x</a>',
				plainTextContent: '{{company}} {{firstName}}',
			},
			contactInfo: {
				contactId: CONTACT_ID,
				email: 'jane@example.com',
				firstName: undefined,
				properties: [
					{ key: 'company', value: '<b>A\r\nB</b>' },
					{ key: 'firstName', value: 'Mallory' },
				],
			},
		});
		expect(subject).toBe('<b>A B</b> ');
		expect(html).toBe(
			'<p>&lt;b&gt;A\r\nB&lt;/b&gt; </p><a href="https://x.example/?c=%3Cb%3EA%0D%0AB%3C%2Fb%3E">x</a>'
		);
		expect(text).toBe('<b>A\r\nB</b> ');
	});

	it('segment audience: emits the List-Unsubscribe header AND the in-body footer', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'segment',
			emailSendId: SEND_ID,
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
			listUnsubscribeHeader: {
				listUnsubscribe: '<https://convex.example/unsub/abc>',
				listUnsubscribePost: 'List-Unsubscribe=One-Click',
			},
			trackingBaseUrl: 'https://track.example.com',
		});

		// Gmail/Yahoo bulk rule: segment blasts carry the List-Unsubscribe header.
		// The one-click endpoint removes by contactId across all topics, so it is
		// valid for a computed segment. They are also bulk, machine-generated mail
		// (Precedence: bulk + Auto-Submitted).
		expect(composed.headers).toEqual({
			Precedence: 'bulk',
			'Auto-Submitted': 'auto-generated',
			'List-Unsubscribe': '<https://convex.example/unsub/abc>',
			'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		});
		// The bulk-sender rules and CAN-SPAM also want a visible opt-out in the
		// body. The footer names no topic, so a segment gets the same one.
		expect(composed.transformConfig).toEqual({
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
			trackingPixelUrl: 'https://track.example.com/t/o/send1',
			trackedLinkBase: { siteUrl: 'https://track.example.com', emailSendId: SEND_ID },
		});
	});

	it('the text/plain alternative carries the footer links whenever the html gets the footer', () => {
		for (const audienceType of ['topic', 'segment'] as const) {
			const composed = composeForSend({
				kind: 'campaign',
				template: baseTemplate,
				contactInfo: baseContactInfo,
				audienceType,
				emailSendId: SEND_ID,
				unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
				preferenceUrl: 'https://site.example/preferences?token=p',
			});
			expect(composed.text).toBe(
				'Hello Jane from Owlat\n\n' +
					'Manage Preferences: https://site.example/preferences?token=p\n' +
					'Unsubscribe: https://site.example/unsubscribe?token=u'
			);
		}
	});

	it('the footer follows a stored text/plain body too', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: { ...baseTemplate, plainTextContent: 'Hello {{firstName}}\n' },
			contactInfo: baseContactInfo,
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
		});
		expect(composed.text).toBe(
			'Hello Jane\n\n' +
				'Manage Preferences: https://site.example/preferences?token=p\n' +
				'Unsubscribe: https://site.example/unsubscribe?token=u'
		);
	});

	it('segment audience without a supplied header emits no List-Unsubscribe', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'segment',
			emailSendId: SEND_ID,
		});
		// No List-Unsubscribe (none supplied), but still bulk machine-generated.
		expect(composed.headers).toEqual({
			Precedence: 'bulk',
			'Auto-Submitted': 'auto-generated',
		});
	});

	it('returns null transformConfig when no transformations apply', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
		});
		expect(composed.transformConfig).toBeNull();
	});

	// PR-51 (RFC 2046 §5.1.4): the text/plain alternative must be derived from
	// the UNTRACKED composer html. The tracking pixel + link rewriting happen
	// later in the Node `transformHtml` half, so the composer's `text` must
	// never carry the open-tracking pixel URL or a /t/c/ redirect link.
	it('emits a clean text/plain alternative that excludes the tracking-pixel URL', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: {
				subject: 'Hi {{firstName}}',
				htmlContent:
					'<body><p>Hello {{firstName}}</p><a href="https://shop.example/sale">Shop the sale</a></body>',
			},
			contactInfo: baseContactInfo,
			audienceType: 'topic',
			emailSendId: SEND_ID,
			trackingBaseUrl: 'https://track.example.com',
		});

		// The tracking config is present (pixel + tracked-link base) on the
		// composer output, proving the html WOULD be tracked downstream …
		expect(composed.transformConfig?.trackingPixelUrl).toBe('https://track.example.com/t/o/send1');
		// … yet the text part is clean: no pixel URL, no /t/c/ redirect, no <img>.
		expect(composed.text).not.toContain('/t/o/');
		expect(composed.text).not.toContain('track.example.com');
		expect(composed.text).not.toContain('/t/c/');
		expect(composed.text).not.toContain('<img');
		// It still carries the real content (personalized text + original link).
		expect(composed.text).toContain('Hello Jane');
		expect(composed.text).toContain('Shop the sale');
	});
});

describe('composeForSend — campaign List-Id (RFC 2919)', () => {
	const baseContactInfo = {
		contactId: CONTACT_ID,
		email: 'jane@example.com',
		firstName: 'Jane',
	};
	const baseTemplate = { subject: 's', htmlContent: '<p></p>' };

	// RFC 2919: optional quoted phrase, then `<list-label "." domain>` where
	// both sides of the join are dot-atom-text (no spaces, no boundary/double
	// dots). Matches the WHOLE header value.
	const DOT_ATOM = String.raw`[A-Za-z0-9!#$%&'*+/=?^_\`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_\`{|}~-]+)*`;
	const LIST_ID_RE = new RegExp(`^(?:"(?:[^"\\\\]|\\\\.)*" )?<${DOT_ATOM}>$`);

	it('topic campaign with a listId input → headers[List-Id] matches the RFC 2919 grammar', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'topic',
			listId: '"Acme Newsletter" <topic-k1234abcd.mail.acme.com>',
		});

		const listId = composed.headers['List-Id'];
		expect(listId).toBeDefined();
		expect(listId).toMatch(LIST_ID_RE);
		expect(listId).toBe('"Acme Newsletter" <topic-k1234abcd.mail.acme.com>');
		// The bracketed identifier carries no spaces.
		const bracket = listId!.slice(listId!.lastIndexOf('<') + 1, listId!.lastIndexOf('>'));
		expect(bracket).not.toMatch(/\s/);
	});

	it('omits List-Id when none is supplied (e.g. segment campaigns)', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'segment',
		});
		expect(composed.headers['List-Id']).toBeUndefined();
	});
});

describe('composeForSend — campaign Feedback-ID (Gmail FBL)', () => {
	const baseContactInfo = {
		contactId: CONTACT_ID,
		email: 'jane@example.com',
		firstName: 'Jane',
	};
	const baseTemplate = { subject: 's', htmlContent: '<p></p>' };

	it('emits a Gmail-format Feedback-ID with campaignId in field 2 and a stable senderid in field 4', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'topic',
			emailSendId: SEND_ID,
			campaignId: CAMPAIGN_ID,
			organizationId: ORG_ID,
		});

		const feedbackId = composed.headers['Feedback-ID'];
		expect(feedbackId).toMatch(FEEDBACK_ID_RE);

		const fields = feedbackFields(composed.headers);
		// field 2 carries the campaignId
		expect(fields[1]).toBe(String(CAMPAIGN_ID));
		// field 4 is the SenderId — non-empty and Gmail's 5–15 char range
		expect(fields[3].length).toBeGreaterThanOrEqual(5);
		expect(fields[3].length).toBeLessThanOrEqual(15);
		// whole header stays within Gmail's 127-byte cap
		expect(new TextEncoder().encode(feedbackId!).length).toBeLessThanOrEqual(127);
	});

	it('the senderid is STABLE across sends from the same organization', () => {
		const sendForCampaign = (campaignId: Id<'campaigns'>): string =>
			feedbackFields(
				composeForSend({
					kind: 'campaign',
					template: baseTemplate,
					contactInfo: baseContactInfo,
					audienceType: 'topic',
					campaignId,
					organizationId: ORG_ID,
				}).headers
			)[3];
		// Same org, different campaigns → identical SenderId anchor.
		expect(sendForCampaign(CAMPAIGN_ID)).toBe(sendForCampaign('campaign99' as Id<'campaigns'>));
	});

	it('omits Feedback-ID when no organizationId anchor is present', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'topic',
			campaignId: CAMPAIGN_ID,
		});
		expect(composed.headers['Feedback-ID']).toBeUndefined();
	});

	it('stays within 127 bytes even for a long campaignId', () => {
		const longCampaignId = 'c'.repeat(200) as Id<'campaigns'>;
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'topic',
			campaignId: longCampaignId,
			organizationId: ORG_ID,
		});
		const fields = feedbackFields(composed.headers);
		expect(new TextEncoder().encode(composed.headers['Feedback-ID']!).length).toBeLessThanOrEqual(
			127
		);
		// The SenderId anchor (last field) is preserved despite trimming.
		expect(fields[3].length).toBeGreaterThanOrEqual(5);
	});

	it('segment audience tags field 3 with the audience type', () => {
		const composed = composeForSend({
			kind: 'campaign',
			template: baseTemplate,
			contactInfo: baseContactInfo,
			audienceType: 'segment',
			campaignId: CAMPAIGN_ID,
			organizationId: ORG_ID,
		});
		expect(feedbackFields(composed.headers)[2]).toBe('segment');
	});
});

describe('composeForSend — transactional', () => {
	it('personalizes against dataVariables', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: {
				subject: 'Order {{orderId}}',
				htmlContent: '<p>Thanks {{name}}, your total is {{total}}</p>',
			},
			dataVariables: { orderId: '12345', name: 'Jane', total: 99 },
		});

		expect(composed.subject).toBe('Order 12345');
		expect(composed.html).toBe('<p>Thanks Jane, your total is 99</p>');
		expect(composed.headers).toEqual({ 'Auto-Submitted': 'auto-generated' });
		expect(composed.transformConfig).toBeNull();
	});

	it("writes a repeated block's Outlook comments and custom HTML once per entry, whole", () => {
		const repeat = { variable: 'lines', itemAlias: 'line' };
		const blocks = [
			{
				id: 'button',
				type: 'button',
				content: {
					text: 'Track {{line.name}}',
					url: 'https://example.com/track/{{line.id}}',
					backgroundColor: '#000000',
					textColor: '#ffffff',
					borderRadius: 8,
					repeat,
				},
			},
			{
				// Outlook draws a button of a known width and text as a shape.
				id: 'shape',
				type: 'button',
				content: {
					text: 'Track',
					url: 'https://example.com/shape/{{line.id}}',
					backgroundColor: '#000000',
					textColor: '#ffffff',
					borderRadius: 8,
					buttonWidth: '200px',
					repeat,
				},
			},
			{
				id: 'raw',
				type: 'rawHtml',
				content: { html: '<table><tr><td>Item {{line.name}}</td></tr></table>', repeat },
			},
		] as unknown as Parameters<typeof renderEmailHtml>[0];
		const htmlContent = renderEmailHtml(blocks, { variableType: 'data', sendTimeBlockLogic: true });
		const send = (lines: unknown[]) =>
			composeForSend({
				kind: 'transactional',
				template: { subject: 's', htmlContent },
				dataVariables: { lines },
			}).html;
		const count = (html: string, part: string | RegExp) => html.split(part).length - 1;
		const none = send([]);
		const one = send([{ id: 'a b', name: 'Tent & "poles"' }]);
		const two = send([
			{ id: 'a b', name: 'Tent & "poles"' },
			{ id: '7', name: 'Stove' },
		]);

		const added = (html: string, part: string | RegExp) => count(html, part) - count(none, part);
		for (const part of [/<!--\[if [^\]]*mso/, '<![endif]', '<v:roundrect', '<table', '</table>']) {
			expect(added(one, part)).toBeGreaterThan(0);
			expect(added(two, part)).toBe(2 * added(one, part));
		}
		expect(count(two, /<!--\[if/)).toBe(count(two, '<![endif]'));
		expect(two).toContain('Item Tent &amp; &quot;poles&quot;');
		expect(two).toContain('Item Stove');
		expect(two).toContain('https://example.com/track/a%20b');
		expect(two).not.toMatch(/owlat:|\{\{/);
	});

	it('derives a text part without the hidden preheader, or from the preheader alone for an image-only email', () => {
		const html = (body: string) =>
			renderEmailHtml(body ? [{ id: 't', type: 'text', content: { html: body } } as never] : [], {
				variableType: 'data',
				preheaderText: 'Order {{orderId}} is on its way',
			});
		const textOf = (htmlContent: string) =>
			composeForSend({
				kind: 'transactional',
				template: { subject: 's', htmlContent },
				dataVariables: { orderId: 'A-7' },
			}).text;

		expect(textOf(html('<p>Thanks for your order</p>'))).toBe('Thanks for your order');
		expect(textOf(html(''))).toBe('Order A-7 is on its way');
	});

	it('drops a preheader whose tokens all resolve empty from an image-only email', () => {
		const htmlContent = renderEmailHtml(
			[{ id: 'i', type: 'image', content: { src: 'https://example.com/a.png', alt: '' } } as never],
			{ variableType: 'data', preheaderText: "{{name|''}}" }
		);
		expect(htmlContent).toContain('&zwnj;');
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent },
		});
		expect(composed.html).not.toContain('&zwnj;');
		expect(composed.html).toContain('https://example.com/a.png');
		expect(composed.text).toBe('');
	});

	it('returns merged attachment refs', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p></p>' },
			attachmentRefs: [{ filename: 'invoice.pdf', url: 'https://storage/invoice.pdf' }],
		});
		expect(composed.attachmentRefs).toEqual([
			{ filename: 'invoice.pdf', url: 'https://storage/invoice.pdf' },
		]);
	});

	it('html body uses html escaping for dataVariables values', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p>{{userInput}}</p>' },
			dataVariables: { userInput: '<script>alert(1)</script>' },
		});
		expect(composed.html).toContain('&lt;script&gt;');
	});

	it('emits an unsubscribe footer transformConfig when both URLs are supplied', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p></p>' },
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
		});
		expect(composed.transformConfig).toEqual({
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
		});
	});

	it('puts the footer links into the text/plain alternative as well', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p>Your order shipped</p>' },
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
			preferenceUrl: 'https://site.example/preferences?token=p',
		});
		expect(composed.text).toContain('Unsubscribe: https://site.example/unsubscribe?token=u');
	});

	it('a transactional send without the footer has no unsubscribe line in either part', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p>Your order shipped</p>' },
		});
		expect(composed.transformConfig).toBeNull();
		expect(composed.text).toBe('Your order shipped');
	});

	it('no footer when only one of the two URLs is supplied', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p></p>' },
			unsubscribeUrl: 'https://site.example/unsubscribe?token=u',
		});
		expect(composed.transformConfig).toBeNull();
	});

	it('handles undefined dataVariables gracefully', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 'Hi {{name}}', htmlContent: '<p>Hi {{name}}</p>' },
		});
		expect(composed.subject).toBe('Hi ');
		expect(composed.html).toBe('<p>Hi </p>');
	});

	// CL-01: the transactional composer is the collapse point for the agent 1:1
	// reply path. An automatic reply to a specific inbound message must stamp
	// `Auto-Submitted: auto-replied` (RFC 3834 §2), not `auto-generated`.
	it('stamps Auto-Submitted: auto-replied when autoSubmittedType is auto-replied', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 'Re: Hi', htmlContent: '<p>Re: Hi</p>' },
			autoSubmittedType: 'auto-replied',
		});
		expect(composed.headers['Auto-Submitted']).toBe('auto-replied');
		// Still loop-safe — `auto-replied` is `!= no`.
		expect(isAutomatedMail(composed.headers)).toBe(true);
		// A 1:1 reply must never carry a List-Unsubscribe header.
		expect(composed.headers['List-Unsubscribe']).toBeUndefined();
		expect(composed.headers['List-Unsubscribe-Post']).toBeUndefined();
	});
});

describe('composeForSend — transactional Feedback-ID (Gmail FBL)', () => {
	it('emits a `txn`-stream Feedback-ID — a DISTINCT stream token from campaign', () => {
		const txn = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p></p>' },
			dataVariables: {},
			organizationId: ORG_ID,
		});
		expect(txn.headers['Feedback-ID']).toMatch(FEEDBACK_ID_RE);

		const txnFields = feedbackFields(txn.headers);
		expect(txnFields[0]).toBe('txn');

		// The campaign composer uses a DIFFERENT stream token for the SAME org —
		// transactional / automation complaints aggregate in their own bucket.
		const campaign = composeForSend({
			kind: 'campaign',
			template: { subject: 's', htmlContent: '<p></p>' },
			contactInfo: { email: 'x@y' },
			audienceType: 'topic',
			campaignId: CAMPAIGN_ID,
			organizationId: ORG_ID,
		});
		const campaignFields = feedbackFields(campaign.headers);
		expect(campaignFields[0]).toBe('campaign');
		expect(txnFields[0]).not.toBe(campaignFields[0]);
		// ...but the SenderId anchor (field 4) is shared per organization.
		expect(txnFields[3]).toBe(campaignFields[3]);
	});

	it('stays within Gmail constraints (4 fields, <=127 bytes, 5–15 char SenderId)', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '<p></p>' },
			organizationId: ORG_ID,
		});
		const fields = feedbackFields(composed.headers);
		expect(fields[3].length).toBeGreaterThanOrEqual(5);
		expect(fields[3].length).toBeLessThanOrEqual(15);
		expect(new TextEncoder().encode(composed.headers['Feedback-ID']!).length).toBeLessThanOrEqual(
			127
		);
	});
});

describe('composeForSend — test', () => {
	it('personalizes against sampleContact', () => {
		const composed = composeForSend({
			kind: 'test',
			template: { subject: 'Hi {{firstName}}', htmlContent: '<p>Hello {{firstName}}</p>' },
			sampleContact: { email: 'test@example.com', firstName: 'Test', lastName: 'User' },
		});

		expect(composed.subject).toBe('Hi Test');
		expect(composed.html).toBe('<p>Hello Test</p>');
		expect(composed.headers).toEqual({});
		expect(composed.attachmentRefs).toEqual([]);
		expect(composed.transformConfig).toBeNull();
	});

	it('uses custom variables (extension fields on sampleContact)', () => {
		const composed = composeForSend({
			kind: 'test',
			template: { subject: 'Order {{orderId}}', htmlContent: '<p>{{orderId}}</p>' },
			sampleContact: { email: 'x@y', firstName: 'a', orderId: 'XYZ' },
		});
		expect(composed.subject).toBe('Order XYZ');
		expect(composed.html).toBe('<p>XYZ</p>');
	});

	it('html body uses html escaping', () => {
		const composed = composeForSend({
			kind: 'test',
			template: { subject: 's', htmlContent: '<p>{{firstName}}</p>' },
			sampleContact: { email: 'x@y', firstName: '<b>X</b>' },
		});
		expect(composed.html).toContain('&lt;b&gt;');
	});
});

describe('composeForSend — a marketing test preview', () => {
	const preview = {
		kind: 'test' as const,
		template: {
			subject: 'Hi {{firstName}}',
			htmlContent: '<p>Hi {{firstName}}, <a href="{{unsubscribe_link}}">leave</a></p>',
		},
		sampleContact: { email: 'member@org.example', firstName: 'Test', lastName: 'User' },
		footer: {
			unsubscribeUrl: 'https://app.example/unsubscribe?preview=test',
			preferenceUrl: 'https://app.example/preferences?preview=test',
			language: 'de',
			senderAddress: 'Northwind\n1 Example Street',
		},
		listUnsubscribeHeader: {
			listUnsubscribe: '<https://convex.example/unsub/test-preview>',
			listUnsubscribePost: 'List-Unsubscribe=One-Click',
		},
	};

	it('carries the footer and the one-click header pair a real send carries, untracked', () => {
		const composed = composeForSend(preview);
		expect(composed.headers).toEqual({
			'List-Unsubscribe': '<https://convex.example/unsub/test-preview>',
			'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		});
		expect(composed.transformConfig).toEqual({
			unsubscribeUrl: 'https://app.example/unsubscribe?preview=test',
			preferenceUrl: 'https://app.example/preferences?preview=test',
			footerLanguage: 'de',
			senderAddress: 'Northwind\n1 Example Street',
		});
		expect(composed.html).toContain('href="https://app.example/unsubscribe?preview=test"');
		expect(composed.text).toContain(
			'Northwind\n1 Example Street\n\nEinstellungen verwalten: https://app.example/preferences?preview=test\nAbmelden: https://app.example/unsubscribe?preview=test'
		);
	});
});

describe('composeForSend — a conditional block of a marketing email', () => {
	const blocks = [
		{
			id: 'known',
			type: 'text',
			content: {
				html: '<p>Welcome back, {{firstName}}</p>',
				condition: { variable: 'firstName', operator: 'exists' },
			},
		},
		{
			id: 'unknown',
			type: 'text',
			content: {
				html: '<p>Tell us your name</p>',
				condition: { variable: 'firstName', operator: 'notExists' },
			},
		},
		{
			id: 'link',
			type: 'text',
			content: {
				html: '<p>Only with a link</p>',
				condition: { variable: 'unsubscribe_link', operator: 'exists' },
			},
		},
		{ id: 'all', type: 'text', content: { html: '<p>News</p>' } },
	] as unknown as Parameters<typeof renderEmailHtml>[0];
	const options = { sendTimeBlockLogic: true };
	const template = {
		subject: 'News',
		htmlContent: renderEmailHtml(blocks, options),
		plainTextContent: renderPlainText(blocks, options),
	};
	const named = { email: 'ada@example.com', firstName: 'Ada' };
	const nameless = { email: 'x@example.com', firstName: '' };
	const unsubscribeUrl = 'https://app.example.com/unsubscribe?token=t';

	it.each([
		['campaign', named, { kind: 'campaign', template, contactInfo: named, unsubscribeUrl }],
		['campaign', nameless, { kind: 'campaign', template, contactInfo: nameless, unsubscribeUrl }],
		['automation', named, { kind: 'automation', template, contactInfo: named }],
		['automation', nameless, { kind: 'automation', template, contactInfo: nameless }],
		['test', named, { kind: 'test', template, sampleContact: named }],
		['archive copy', nameless, { kind: 'archive_snapshot', template }],
	] as [string, typeof named, Parameters<typeof composeForSend>[0]][])(
		'%s: html and text show what fits %o',
		(_kind, contact, input) => {
			const composed = composeForSend(input);
			for (const body of [composed.html, composed.text]) {
				expect(body).toContain('News');
				expect(body.includes('Welcome back, Ada')).toBe(contact.firstName !== '');
				expect(body.includes('Tell us your name')).toBe(contact.firstName === '');
				// A link the send adds is no fact about the contact.
				expect(body).not.toContain('Only with a link');
				expect(body).not.toContain('owlat:');
			}
		}
	);

	it('a condition asks only about what every marketing send knows', () => {
		const asksForId = [
			{
				id: 'id',
				type: 'text',
				content: {
					html: '<p>Has an id</p>',
					condition: { variable: 'contactId', operator: 'exists' },
				},
			},
			blocks[3],
		] as typeof blocks;
		const composed = composeForSend({
			kind: 'campaign',
			template: {
				subject: 'News',
				htmlContent: renderEmailHtml(asksForId, options),
				plainTextContent: renderPlainText(asksForId, options),
			},
			contactInfo: { ...named, contactId: CONTACT_ID },
		});
		expect(composed.html).not.toContain('Has an id');
		expect(composed.text).not.toContain('Has an id');
	});

	it('a name shaped like a marker cannot hide a part of the email', () => {
		const first = composeForSend({
			kind: 'automation',
			template: {
				subject: 'News',
				htmlContent: '<p>Hi {{firstName}}</p><p>Read this</p><p>{{lastName}}</p>',
				plainTextContent: 'Hi {{firstName}}\n\nRead this\n\n{{lastName}}',
			},
			contactInfo: {
				email: 'x@example.com',
				firstName: conditionRegionStart({ variable: 'nobody', operator: 'exists' }),
				lastName: CONDITION_REGION_END,
			},
		});
		// The worker composes the step's email a second time, as it does a test.
		const second = composeForSend({
			kind: 'transactional',
			isComposed: true,
			template: { subject: first.subject, htmlContent: first.html, plainTextContent: first.text },
		});
		expect(second.html).toContain('Read this');
		expect(second.text).toContain('Read this');
	});
});

describe('composeForSend — {{unsubscribe_link}}', () => {
	const contactInfo = { contactId: CONTACT_ID, email: 'jane@example.com', firstName: 'Jane' };
	const template = {
		subject: 'News {{unsubscribe_link}}',
		htmlContent: '<p><a href="{{unsubscribe_link}}">Unsubscribe</a></p>',
		plainTextContent: 'Leave: {{unsubscribe_link}}',
	};

	it("resolves to the contact's unsubscribe URL in a campaign, html and text part", () => {
		const composed = composeForSend({
			kind: 'campaign',
			template,
			contactInfo,
			unsubscribeUrl: 'https://app.example/unsubscribe?token=u',
			preferenceUrl: 'https://app.example/preferences?token=p',
		});
		expect(composed.html).toBe(
			'<p><a href="https://app.example/unsubscribe?token=u">Unsubscribe</a></p>'
		);
		expect(composed.text).toContain('Leave: https://app.example/unsubscribe?token=u');
		// Not in the subject: a header is no place for a signed link.
		expect(composed.subject).toBe('News ');
	});

	it('keeps a value a transactional API caller supplied under that name', () => {
		const composed = composeForSend({
			kind: 'transactional',
			template: { subject: 's', htmlContent: '{{unsubscribe_link}}' },
			dataVariables: { unsubscribe_link: 'https://shop.example/leave' },
			unsubscribeUrl: 'https://app.example/unsubscribe?token=u',
			preferenceUrl: 'https://app.example/preferences?token=p',
		});
		expect(composed.html).toBe('https://shop.example/leave');
	});
});

describe('composeForSend — the document title', () => {
	const htmlContent = renderEmailHtml(
		[{ id: 't', type: 'text', content: { html: 'Body', blockType: 'paragraph' } } as never],
		{}
	);
	const titleOf = (input: Parameters<typeof composeForSend>[0]) =>
		/<title>(.*?)<\/title>/.exec(composeForSend(input).html)?.[1];
	const subject = "{{firstName|'Friend'}}, <sale> & more";
	const contactInfo = { email: 'x@example.com', firstName: 'Tom & "Jo"' };
	const title = 'Tom &amp; &quot;Jo&quot;, &lt;sale&gt; &amp; more';

	it('is the subject each recipient gets, escaped for html', () => {
		const template = { subject, htmlContent };
		expect(titleOf({ kind: 'campaign', template, contactInfo })).toBe(title);
		expect(titleOf({ kind: 'automation', template, contactInfo })).toBe(title);
		expect(titleOf({ kind: 'transactional', template, dataVariables: contactInfo })).toBe(title);
		expect(titleOf({ kind: 'test', template, sampleContact: contactInfo })).toBe(title);
		// The next recipient of the same stored html has none of the first one's values.
		const other = { email: 'y@example.com', firstName: 'Ada' };
		expect(titleOf({ kind: 'campaign', template, contactInfo: other })).toBe(
			'Ada, &lt;sale&gt; &amp; more'
		);
	});

	it('names nobody in the public archive copy', () => {
		expect(titleOf({ kind: 'archive_snapshot', template: { subject, htmlContent } })).toBe(
			'Friend, &lt;sale&gt; &amp; more'
		);
	});

	it('is kept when an already composed message is composed again under another subject', () => {
		const first = composeForSend({
			kind: 'test',
			template: { subject, htmlContent },
			sampleContact: contactInfo,
		});
		const template = { subject: `[TEST] ${first.subject}`, htmlContent: first.html };
		expect(titleOf({ kind: 'transactional', template })).toBe(title);
	});

	it('takes a subject with replacement patterns as written, and stays out of the text part', () => {
		const template = { subject: "Save $& and $' now", htmlContent };
		expect(titleOf({ kind: 'transactional', template })).toBe('Save $&amp; and $&#39; now');
		expect(composeForSend({ kind: 'transactional', template }).text).toBe('Body');
	});

	it('leaves html without an empty title in its head alone', () => {
		for (const html of [
			'<p>No head</p>',
			'<html><head><title>Own</title></head><body>Hi</body></html>',
			'<html><head></head><body><svg><title></title></svg></body></html>',
		]) {
			const template = { subject, htmlContent: html };
			expect(composeForSend({ kind: 'transactional', template }).html).toBe(html);
		}
	});
});

describe('composeForSend — a Gmail promotion', () => {
	const htmlContent = renderEmailHtml(
		[
			{
				id: 't',
				type: 'text',
				content: { html: 'Hi {{firstName}}', blockType: 'paragraph' },
			} as never,
		],
		{}
	);
	const template = { subject: 'Sale', htmlContent };
	const contactInfo = { email: 'x@example.com', firstName: '"Jo"' };
	const gmailPromotionMarkup =
		'<script type="application/ld+json">[{"description":"$& 20% off"}]</script>';

	it.each(['campaign', 'test'] as const)(
		'ends the head of a %s and leaves the rest of it byte-identical',
		(kind) => {
			const input = { kind, template, contactInfo, sampleContact: contactInfo } as const;
			const plain = composeForSend(input);
			const promoted = composeForSend({ ...input, gmailPromotionMarkup });
			expect(promoted.html).toContain(`${gmailPromotionMarkup}</head>`);
			expect(promoted.html.split(gmailPromotionMarkup).join('')).toBe(plain.html);
			expect(promoted.text).toBe(plain.text);
			expect(promoted.text).not.toContain('20% off');
		}
	);

	it('survives the tracking pass as written, its link unwrapped', () => {
		const markup =
			'<script type="application/ld+json">[{"url":"https://example.com/sale?a=1&b=2"}]</script>';
		const composed = composeForSend({
			kind: 'campaign',
			template,
			contactInfo,
			gmailPromotionMarkup: markup,
		});
		const sent = transformHtml(composed.html, {
			trackedLinkBase: { siteUrl: 'https://track.example', emailSendId: 'send1' },
			viewInBrowserUrl: 'https://site.example/archive?token=a',
		});
		expect(sent).toContain(markup);
	});
});

describe('composeForSend — archive_snapshot', () => {
	it('subject passed through raw, html personalized against empty placeholder', () => {
		const composed = composeForSend({
			kind: 'archive_snapshot',
			template: {
				subject: 'Newsletter for {{firstName}}',
				htmlContent: "<p>Hi {{firstName}}, from {{company|'Owlat'}}</p>",
			},
		});

		expect(composed.subject).toBe('Newsletter for {{firstName}}');
		expect(composed.html).toBe('<p>Hi , from Owlat</p>');
		expect(composed.headers).toEqual({});
		expect(composed.transformConfig).toBeNull();
	});
});

describe('composeForSend — automation', () => {
	it('personalizes against contactInfo, no tracking', () => {
		const composed = composeForSend({
			kind: 'automation',
			template: { subject: 'Hi {{firstName}}', htmlContent: '<p>Hello {{firstName}}</p>' },
			contactInfo: { email: 'jane@example.com', firstName: 'Jane', lastName: 'Doe' },
		});

		expect(composed.subject).toBe('Hi Jane');
		expect(composed.html).toBe('<p>Hello Jane</p>');
		expect(composed.headers).toEqual({ 'Auto-Submitted': 'auto-generated' });
		expect(composed.attachmentRefs).toEqual([]);
		expect(composed.transformConfig).toBeNull();
	});

	it('html body uses html escaping', () => {
		const composed = composeForSend({
			kind: 'automation',
			template: { subject: 's', htmlContent: '<p>{{firstName}}</p>' },
			contactInfo: { email: 'x@y', firstName: '<script>x</script>' },
		});
		expect(composed.html).toContain('&lt;script&gt;');
	});

	it('emits List-Unsubscribe header for marketing steps when supplied', () => {
		const composed = composeForSend({
			kind: 'automation',
			template: { subject: 'Hi {{firstName}}', htmlContent: '<p>Hello {{firstName}}</p>' },
			contactInfo: { email: 'jane@example.com', firstName: 'Jane' },
			listUnsubscribeHeader: {
				listUnsubscribe: '<https://convex.example/unsub/abc>',
				listUnsubscribePost: 'List-Unsubscribe=One-Click',
			},
		});

		// Automation mail always carries Auto-Submitted (RFC 3834 §5); marketing
		// steps additionally carry the supplied List-Unsubscribe header.
		expect(composed.headers).toEqual({
			'Auto-Submitted': 'auto-generated',
			'List-Unsubscribe': '<https://convex.example/unsub/abc>',
			'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
		});
		expect(composed.transformConfig).toBeNull();
	});
});

describe('composeForSend — the postal address appears once', () => {
	const kit = {
		...DEFAULT_BRAND_KIT_DESIGN,
		isConfigured: true,
		footerCompanyName: 'Northwind',
		footerAddress: '1 Example Street\n12345 Example City',
	};
	let n = 0;
	const blocks = brandFooterBlocks(kit, () => `ftr${n++}`);
	const withBlock = {
		subject: 'News',
		htmlContent: renderEmailHtml([
			{ id: 'body', type: 'text', content: { html: '<p>Hello</p>' } } as never,
			...blocks,
		]),
		plainTextContent: renderPlainText(blocks),
	};
	const campaign = (template: typeof withBlock) => ({
		kind: 'campaign' as const,
		template,
		contactInfo: { contactId: CONTACT_ID, email: 'jane@example.com' },
		unsubscribeUrl: 'https://app.example/unsubscribe?token=u',
		preferenceUrl: 'https://app.example/preferences?token=p',
		senderAddress: senderPostalAddress(kit),
	});
	const occurrences = (haystack: string) => haystack.split('1 Example Street').length - 1;

	it('leaves the address out of the footer when the brand kit footer block carries it', () => {
		expect(withBlock.htmlContent).toContain('data-owlat-postal-address');
		const composed = composeForSend(campaign(withBlock));
		const html = transformHtml(composed.html, composed.transformConfig!);
		expect(occurrences(html)).toBe(1);
		expect(occurrences(composed.text)).toBe(1);
		// The two links stay.
		expect(html).toContain('href="https://app.example/unsubscribe?token=u"');
		expect(html).toContain('href="https://app.example/preferences?token=p"');
		expect(composed.text).toContain('Unsubscribe: https://app.example/unsubscribe?token=u');
	});

	it('keeps the address in the text part when the author wrote a text body without it', () => {
		const composed = composeForSend(campaign({ ...withBlock, plainTextContent: 'Hello' }));
		const html = transformHtml(composed.html, composed.transformConfig!);
		expect(occurrences(html)).toBe(1);
		expect(occurrences(composed.text)).toBe(1);
	});

	it('keeps the address in the footer when it was edited out of the block', () => {
		const [address] = blocks;
		const edited = {
			...address!,
			content: { ...address!.content, html: '<strong>Northwind</strong>' },
		} as typeof address;
		const template = {
			subject: 'News',
			htmlContent: renderEmailHtml([edited!]),
			plainTextContent: 'Northwind',
		};
		expect(template.htmlContent).toContain('data-owlat-postal-address');
		const composed = composeForSend(campaign(template));
		const html = transformHtml(composed.html, composed.transformConfig!);
		expect(occurrences(html)).toBe(1);
		expect(occurrences(composed.text)).toBe(1);
	});

	it('counts an address line the author formatted inside the block', () => {
		const [address] = blocks;
		const formatted = {
			...address!,
			content: {
				...address!.content,
				html: '<strong>Northwind</strong><br>1 <em>Example</em> Street<br>12345 Example&nbsp;City',
			},
		} as typeof address;
		const template = {
			subject: 'News',
			htmlContent: renderEmailHtml([formatted!]),
			plainTextContent: 'Northwind\n1 Example Street\n12345 Example City',
		};
		const composed = composeForSend(campaign(template));
		expect(composed.transformConfig).not.toHaveProperty('senderAddress');
		expect(occurrences(composed.text)).toBe(1);
	});

	it.each([
		{ name: 'Northwind', address: '1 Example Street\n12345 Example City' },
		{ name: "Smith & O'Brien", address: '1 Example Street\n12345 Example City' },
		{ name: '', address: '1 Example Street\n12345 Example City' },
	])(
		'leaves the address out once for a footer block saved without the mark ($name)',
		({ name, address }) => {
			const oldKit = { ...kit, footerCompanyName: name, footerAddress: address };
			// The block as the builder inserted it before it carried the flag.
			const legacy = brandFooterBlocks(oldKit, () => 'old').map((block) => {
				const { postalAddress: _flag, ...content } = block.content as { postalAddress?: true };
				return { ...block, content } as typeof block;
			});
			const template = {
				subject: 'News',
				htmlContent: renderEmailHtml(legacy),
				plainTextContent: renderPlainText(legacy),
			};
			expect(template.htmlContent).not.toContain('data-owlat-postal-address');
			const composed = composeForSend({
				...campaign(template),
				senderAddress: senderPostalAddress(oldKit),
			});
			const html = transformHtml(composed.html, composed.transformConfig!);
			expect(occurrences(html)).toBe(1);
			expect(occurrences(composed.text)).toBe(1);
			expect(html).toContain('href="https://app.example/unsubscribe?token=u"');
		}
	);

	it('recognises the footer block html an older renderer stored', () => {
		const stored =
			'<div style="font-size:12px;color:#374151;line-height:1.6;mso-line-height-rule:exactly;text-align:center"><strong>Northwind</strong><br />1 Example Street<br />12345 Example City</div>';
		const composed = composeForSend(
			campaign({ subject: 'News', htmlContent: stored, plainTextContent: '' })
		);
		expect(composed.transformConfig).not.toHaveProperty('senderAddress');
	});

	it('keeps the address when an unmarked block shows a different one', () => {
		const oldKit = { ...kit, footerAddress: '9 Former Road\n12345 Example City' };
		const legacy = brandFooterBlocks(oldKit, () => 'old').map((block) => {
			const { postalAddress: _flag, ...content } = block.content as { postalAddress?: true };
			return { ...block, content } as typeof block;
		});
		const composed = composeForSend(
			campaign({
				subject: 'News',
				htmlContent: renderEmailHtml(legacy),
				plainTextContent: renderPlainText(legacy),
			})
		);
		const html = transformHtml(composed.html, composed.transformConfig!);
		expect(occurrences(html)).toBe(1);
	});

	it('still prints the address when the body has no footer block', () => {
		const bare = { subject: 'News', htmlContent: '<p>Hello</p>', plainTextContent: 'Hello' };
		const composed = composeForSend(campaign(bare));
		const html = transformHtml(composed.html, composed.transformConfig!);
		expect(occurrences(html)).toBe(1);
		expect(occurrences(composed.text)).toBe(1);
	});
});
