import { afterEach, describe, expect, it, vi } from 'vitest';
import * as emailRenderer from '@owlat/email-renderer';
import { linkEmailCopy } from '../linkEmailCopy';
import { renderSystemEmail } from '../systemEmailRender';
import {
	accountVerificationEmail,
	changeLoginEmailEmail,
	deletionEmail,
	inboxInviteEmail,
	inlineLink,
	invitationEmail,
	newLoginEmailVerificationEmail,
	paragraphsEmail,
	passwordResetEmail,
	singleLine,
	subscriptionConfirmationEmail,
	type SystemEmailContent,
} from '../systemEmails';

vi.mock('@owlat/email-renderer', async (importOriginal) => {
	const actual = await importOriginal<typeof emailRenderer>();
	return { ...actual, renderEmailHtml: vi.fn(actual.renderEmailHtml) };
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(emailRenderer.renderEmailHtml).mockReset();
});

const URL = 'https://owlat.example/verify?token=t1&callbackURL=%2Fdashboard';

/** Every mail with a link, built with names that try to break out of it. */
function linkMails(name: string, locale: 'en' | 'de' = 'en'): Record<string, SystemEmailContent> {
	return {
		invitation: invitationEmail(name, name, name, URL, 'admin', locale),
		inboxInvite: inboxInviteEmail(name, name, name, name, URL, locale),
		passwordReset: passwordResetEmail(name, URL, locale),
		accountVerification: accountVerificationEmail(name, name, URL, locale),
		changeLoginEmail: changeLoginEmailEmail(name, name, URL, locale),
		newLoginEmail: newLoginEmailVerificationEmail(name, name, URL, locale),
		deletion: deletionEmail(name, 'Sonntag, 15. Juni 2025', URL, 'de'),
		subscription: subscriptionConfirmationEmail(name, URL, name, locale),
	};
}

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('every mail with a link', () => {
	it('carries it on the button, and written out below for clients that block buttons', () => {
		const escaped = URL.replace('&', '&amp;');
		for (const [name, content] of Object.entries(linkMails('Ada'))) {
			const { html, text } = renderSystemEmail(content);
			expect(count(html, `href="${escaped}"`), name).toBe(2);
			expect(html, name).toContain(`>${escaped}</a>`);
			// The button and the written-out link, neither followed by a second copy.
			expect(count(text, URL), name).toBe(2);
			expect(text, name).toContain(`\n\n${URL}\n\n`);
			expect(text, name).not.toContain('&amp;');
		}
	});

	it('keeps the button padded and the card at its width in Outlook on Windows', () => {
		const { html } = renderSystemEmail(passwordResetEmail('Ada', URL, 'en'));
		expect(html).toContain('mso-padding-alt:14px 32px');
		expect(html).toContain('<!--[if mso]><table width="540"');
	});

	it('is not changed by line breaks or markup in a name', () => {
		const hostile =
			'Ada\r\n\r\n<img src=x onerror=alert(1)>\u202e"><a href="https://evil.example">';
		for (const [name, content] of Object.entries(linkMails(hostile))) {
			const { html, text } = renderSystemEmail(content);
			expect(html, name).not.toMatch(/<img|<a href="https:\/\/evil/);
			expect(html, name).toContain('&lt;img src=x');
			expect(content.title, name).not.toMatch(/[\r\n\u202e]/);
			// One line, so the name cannot pose as a paragraph of the mail.
			expect(text, name).toContain('Ada <img src=x onerror=alert(1)>"><a href=');
			expect(text, name).not.toContain('\u202e');
			// The mail's own links are the only ones.
			expect(count(html, '<a '), name).toBe(2);
		}
	});

	it('leaves a placeholder in a name alone', () => {
		const { html, text } = renderSystemEmail(passwordResetEmail('{{firstName}}', URL, 'en'));
		expect(html).toContain('Hi {{firstName}}');
		expect(text).toContain('Hi {{firstName}}');
	});
});

describe('the German mails with a link', () => {
	const german = linkMails('Ada', 'de');

	it('are German in the title, the HTML, the text part and the language they declare', () => {
		const english = linkMails('Ada', 'en');
		for (const [name, content] of Object.entries(german)) {
			const { html, text } = renderSystemEmail(content);
			expect(html, name).toMatch(/<html [^>]*lang="de"/);
			expect(html, name).not.toContain('dir="rtl"');
			expect(text, name).toContain('Oder kopiere diesen Link in deinen Browser:');
			// "Sie" and "Ihr" would be the formal address the product does not use.
			expect(text, name).not.toMatch(/\b(Sie|Ihre?[nmrs]?)\b/);
			if (name === 'deletion') continue;
			// No sentence is left in English.
			expect(content.title, name).not.toBe(english[name]!.title);
			const englishLines = new Set(renderSystemEmail(english[name]!).text.split('\n'));
			const kept = text
				.split('\n')
				.filter((line) => /[a-z]/i.test(line) && englishLines.has(line))
				.filter((line) => line !== URL && line !== 'Ada');
			expect(kept, name).toEqual([]);
		}
	});

	it('state the same link lifetimes as the English ones', () => {
		const en = linkEmailCopy('en');
		const de = linkEmailCopy('de');
		const hours = ['passwordReset', 'accountVerification'] as const;
		for (const name of hours) {
			expect(en[name].note).toContain('1 hour');
			expect(de[name].note).toContain('1 Stunde');
		}
		for (const name of ['invitation', 'inboxInvite'] as const) {
			expect(en[name].note).toContain('7 days');
			expect(de[name].note).toContain('7 Tagen');
		}
	});

	it('name the role by its German label', () => {
		const mail = invitationEmail('Acme', 'Sam', 's@acme.example', URL, 'member', 'de');
		expect(renderSystemEmail(mail).text).toContain(
			'Sam (s@acme.example) hat dich zu Acme eingeladen. Deine Rolle: Redakteur.'
		);
	});
});

describe('when the renderer fails', () => {
	it('sends every sentence and link without the layout', () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		vi.mocked(emailRenderer.renderEmailHtml).mockImplementation(() => {
			throw new Error('renderer down');
		});
		for (const [name, content] of Object.entries(linkMails('Ada <b>'))) {
			const { html, text } = renderSystemEmail(content);
			expect(html, name).toContain(`href="${URL.replace('&', '&amp;')}"`);
			expect(html, name).toContain(`<html lang="${content.lang}"`);
			expect(html, name).toContain('Ada &lt;b&gt;');
			expect(html, name).not.toContain('<b>');
			expect(text, name).toContain(URL);
			expect(text, name).toContain('Ada <b>');
		}
		expect(
			renderSystemEmail(paragraphsEmail('T', undefined, [inlineLink(URL, 'Pick another time')]))
				.text
		).toBe(`Pick another time (${URL})`);
	});
});

describe('the mails', () => {
	it('title the document in the language of the text', () => {
		const { html } = renderSystemEmail(
			invitationEmail('Acme & Co', "O'Brien", 'o@acme.example', URL, 'admin', 'en')
		);
		expect(html).toContain('<title>You&#39;re invited to join Acme &amp; Co</title>');
		expect(html).toMatch(/<html [^>]*lang="en"/);
	});

	it('name the "member" wire role by its app label', () => {
		const text = (role: string) =>
			renderSystemEmail(invitationEmail('Acme', 'Sam', 's@acme.example', URL, role, 'en')).text;
		expect(text('member')).toContain('has invited you to join Acme as an Editor.');
		expect(text('admin')).toContain('has invited you to join Acme as an Admin.');
	});

	it('sign a subscription confirmation on behalf of the team', () => {
		const { text } = renderSystemEmail(
			subscriptionConfirmationEmail('Anne', URL, 'Team & Co', 'en')
		);
		expect(text).toContain('Hi Anne,');
		expect(text).toContain('Sent by Owlat on behalf of Team & Co');
	});

	it('list what a deletion removes in the text part', () => {
		const { html, text } = renderSystemEmail(deletionEmail('u@x.example', 'Monday', URL));
		expect(html).toContain('<li>API keys and webhooks</li>');
		expect(text).toContain('- Analytics and reports\n- API keys and webhooks\n');
		expect(text).toContain('This is an automated email from Owlat');
	});

	it('carry the paragraphs of an alert, and no footer it never had', () => {
		const { html, text } = renderSystemEmail(paragraphsEmail('Alarm', 'de', ['Eins', 'Zwei']));
		expect(text).toBe('Eins\n\nZwei');
		expect(html).toMatch(/<html [^>]*lang="de"/);
		expect(html).not.toContain('Sent by Owlat');
	});

	it('write a labelled link with its URL in the text part', () => {
		const { text } = renderSystemEmail(
			paragraphsEmail('T', undefined, [inlineLink(URL, 'Pick another time')])
		);
		expect(text).toBe(`Pick another time (${URL})`);
	});
});

describe('singleLine', () => {
	it('joins lines, and keeps emoji and joiners', () => {
		expect(singleLine(' Ada\u2028\tand\r\nBob ')).toBe('Ada and Bob');
		expect(singleLine('\u{1f469}\u200d\u{1f4bb} Ada')).toBe('\u{1f469}\u200d\u{1f4bb} Ada');
	});
});
