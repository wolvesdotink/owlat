/**
 * What a message holds when its design opens, with the REAL email builder: the
 * written text goes into a first text block, the signature and the quoted mail
 * stay below the design, and the message body follows every edit.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, type VueWrapper } from '@vue/test-utils';
import {
	createBlock,
	defaultTheme,
	type EditorBlock,
	type TextBlockContent,
} from '@owlat/email-builder';
import { applySignatureToBody } from '~/composables/postbox/usePostboxSignatureBody';
import { replaceAnswerText, splitAnswerBody } from '~/utils/answerDraft';
import { appendShareLinkBlock } from '~/utils/postboxShareLink';
import { builderFits, button, mountBody, stubDesignHost, text } from './composerBodyDesignHarness';

beforeEach(stubDesignHost);

describe('what the message already holds when the design opens', () => {
	const SIGNATURE = '<br><br><div data-postbox-signature="true"><p>Ines Ortiz</p></div>';
	const QUOTE =
		'<br><br><div class="gmail_quote"><div>On Monday, Jonas wrote:</div>' +
		'<blockquote class="gmail_quote"><p>Could you send the invoice?</p></blockquote></div>';
	const WRITTEN = '<p>Here it <b>is</b></p>';

	const htmlOf = (block: EditorBlock | undefined) => (block!.content as TextBlockContent).html;
	const written = (bodyHtml: string) => splitAnswerBody(bodyHtml).fresh;
	const below = (wrapper: VueWrapper) => wrapper.find('[data-testid="postbox-design-tail"]');

	async function typeInto(wrapper: VueWrapper, id: string, html: string) {
		const block = wrapper.get(`[data-block-id="${id}"]`);
		await block.trigger('click');
		await block.trigger('dblclick');
		await flushPromises();
		const editor = wrapper.get<HTMLElement>('[data-inline-text]');
		editor.element.innerHTML = html;
		await editor.trigger('input');
		await flushPromises();
	}

	it('starts the design with the written text', async () => {
		const { wrapper, bodyBlocks, errors } = await mountBody([], 'full', WRITTEN);
		expect(errors).toEqual([]);
		expect(bodyBlocks.value.map((block) => [block.type, htmlOf(block)])).toEqual([
			['text', WRITTEN],
		]);
		expect(wrapper.find(`[data-block-id="${bodyBlocks.value[0]!.id}"]`).exists()).toBe(true);
		// Where the design begins: undo cannot take the text away.
		expect(button('Undo (Ctrl + Z)')!.disabled).toBe(true);
	});

	it('keeps the message in step with every edit, not only the first', async () => {
		const { wrapper, bodyBlocks, bodyHtml } = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		const id = bodyBlocks.value[0]!.id;
		await typeInto(wrapper, id, '<p>H</p>');
		for (const html of ['<p>Hello</p>', '<p>Hello Jonas</p>']) {
			const editor = wrapper.get<HTMLElement>('[data-inline-text]');
			editor.element.innerHTML = html;
			await editor.trigger('input');
			await flushPromises();
			expect(htmlOf(bodyBlocks.value[0])).toBe(html);
			expect(written(bodyHtml.value)).toContain(html);
		}
		expect(splitAnswerBody(bodyHtml.value).tail).toBe(QUOTE);
	});

	it('starts empty when nothing but an empty line was written', async () => {
		const { bodyBlocks, bodyHtml } = await mountBody([], 'full', `<p><br></p>${QUOTE}`);
		expect(bodyBlocks.value).toEqual([]);
		expect(bodyHtml.value).toBe(QUOTE);
	});

	it('shows the signature and the quoted mail below the design and leaves them as they are', async () => {
		const { wrapper, bodyBlocks, bodyHtml } = await mountBody(
			[],
			'full',
			`${WRITTEN}${SIGNATURE}${QUOTE}`
		);
		expect(below(wrapper).text()).toContain('Ines Ortiz');
		expect(below(wrapper).text()).toContain('Could you send the invoice?');
		expect(JSON.stringify(bodyBlocks.value)).not.toMatch(/Ines Ortiz|Could you send/);

		await typeInto(wrapper, bodyBlocks.value[0]!.id, '<p>Attached</p>');
		expect(splitAnswerBody(bodyHtml.value).tail).toBe(`${SIGNATURE}${QUOTE}`);
		// The text the checks before sending read is the design's.
		expect(written(bodyHtml.value)).toContain('<p>Attached</p>');
		expect(written(bodyHtml.value)).not.toContain('Here it');
	});

	it('shows nothing below a design in a message without either', async () => {
		const { wrapper } = await mountBody([], 'full', WRITTEN);
		expect(below(wrapper).exists()).toBe(false);
	});

	it('shows a signature picked while the design is open', async () => {
		const { wrapper, bodyHtml, bodyBlocks } = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		const before = bodyBlocks.value;
		bodyHtml.value = applySignatureToBody(bodyHtml.value, '<p>Ines Ortiz</p>');
		await flushPromises();
		expect(below(wrapper).text()).toMatch(/Ines Ortiz.*Jonas wrote/);
		expect(bodyBlocks.value).toBe(before);
	});

	it('does not add the text again when the draft is opened a second time', async () => {
		const first = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		first.wrapper.unmount();
		const again = await mountBody(first.bodyBlocks.value, 'full', first.bodyHtml.value);
		expect(again.bodyBlocks.value).toHaveLength(1);
		expect(again.bodyHtml.value).toBe(first.bodyHtml.value);
	});

	it('stays empty when every block was deleted', async () => {
		const first = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		first.bodyBlocks.value = [];
		await flushPromises();
		expect(first.bodyHtml.value).toBe(QUOTE);
		first.wrapper.unmount();
		const again = await mountBody([], 'full', first.bodyHtml.value);
		expect(again.bodyBlocks.value).toEqual([]);
	});

	it('keeps text an older draft holds beside its design', async () => {
		const { bodyBlocks } = await mountBody([text('t1', '<p>Hi</p>')], 'full', WRITTEN);
		expect(bodyBlocks.value.map(htmlOf)).toEqual([WRITTEN, '<p>Hi</p>']);
	});

	it('takes the text over on a screen too narrow for the canvas', async () => {
		builderFits.value = false;
		const { bodyBlocks } = await mountBody([], 'full', WRITTEN);
		expect(bodyBlocks.value.map(htmlOf)).toEqual([WRITTEN]);
	});

	it('puts a share link that replaces an attachment into the design', async () => {
		const { bodyBlocks, bodyHtml } = await mountBody([], 'full', WRITTEN);
		bodyHtml.value = appendShareLinkBlock(
			bodyHtml.value,
			'<p><a href="https://example.com/s/1">plan.pdf</a></p>'
		);
		await flushPromises();
		expect(bodyBlocks.value).toHaveLength(2);
		expect(htmlOf(bodyBlocks.value[0])).toBe(WRITTEN);
		expect(htmlOf(bodyBlocks.value[1])).toContain('https://example.com/s/1');
		expect(written(bodyHtml.value).split('https://example.com/s/1')).toHaveLength(2);
	});

	it('puts an AI draft in place of the written text, and that text back on Discard', async () => {
		const divider = { ...createBlock('divider', defaultTheme), id: 'd1' };
		const { bodyBlocks, bodyHtml } = await mountBody([], 'full', `${WRITTEN}${QUOTE}`);
		bodyBlocks.value = [...bodyBlocks.value, divider];
		await flushPromises();
		const writtenBefore = written(bodyHtml.value);

		bodyHtml.value = replaceAnswerText(bodyHtml.value, 'Sent on Friday.');
		await flushPromises();
		expect(bodyBlocks.value.map((block) => block.type)).toEqual(['text', 'divider']);
		expect(htmlOf(bodyBlocks.value[0])).toBe('<p>Sent on Friday.</p>');

		bodyHtml.value = `${writtenBefore}${QUOTE}`;
		await flushPromises();
		expect(htmlOf(bodyBlocks.value[0])).toBe(WRITTEN);
		expect(bodyBlocks.value[1]!.id).toBe('d1');
	});

	describe('a picture pasted into the text', () => {
		const PICTURE = '<p>See</p><img data-inline-cid="a1@owlat.inline" alt="Plan">';
		const URL = 'https://files.example.com/a1?x=1&y=2';

		it('shows from its own URL and is stored by its part', async () => {
			const { wrapper, bodyBlocks, bodyHtml, imageUrls } = await mountBody([], 'full', PICTURE);
			expect(htmlOf(bodyBlocks.value[0])).toContain('src="cid:a1@owlat.inline"');
			// The send drops a part the text no longer names, by this marker.
			expect(written(bodyHtml.value)).toContain('data-inline-cid="a1@owlat.inline"');

			imageUrls.value = new Map([['a1@owlat.inline', URL]]);
			await flushPromises();
			const id = bodyBlocks.value[0]!.id;
			const shown = wrapper
				.get(`[data-block-id="${id}"]`)
				.findAll('[data-rendered-block]')
				.flatMap((host) => [...host.element.shadowRoot!.querySelectorAll('img')]);
			expect(shown.map((img) => img.getAttribute('src'))).toEqual([URL]);

			const block = wrapper.get(`[data-block-id="${id}"]`);
			await block.trigger('click');
			await block.trigger('dblclick');
			await flushPromises();
			const editor = wrapper.get<HTMLElement>('[data-inline-text]');
			expect(editor.element.querySelector('img')!.getAttribute('src')).toBe(URL);
			editor.element.querySelector('p')!.textContent = 'Look';
			await editor.trigger('input');
			await flushPromises();
			expect(htmlOf(bodyBlocks.value[0])).toContain('<p>Look</p>');
			expect(htmlOf(bodyBlocks.value[0])).toContain('src="cid:a1@owlat.inline"');
			expect(htmlOf(bodyBlocks.value[0])).not.toContain('files.example.com');
		});

		it('is not dropped as an empty block when it is all that was written', async () => {
			const { wrapper, bodyBlocks } = await mountBody(
				[],
				'full',
				'<img data-inline-cid="a1@owlat.inline" alt="Plan">'
			);
			const block = wrapper.get(`[data-block-id="${bodyBlocks.value[0]!.id}"]`);
			await block.trigger('click');
			await block.trigger('dblclick');
			await flushPromises();
			await wrapper.get('[data-inline-text]').trigger('keydown', { key: 'Escape' });
			await flushPromises();
			expect(wrapper.find('[data-inline-text]').exists()).toBe(false);
			expect(bodyBlocks.value).toHaveLength(1);
		});
	});
});
