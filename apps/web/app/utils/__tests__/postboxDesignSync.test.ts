import { describe, expect, it } from 'vitest';
import { createBlock, defaultTheme } from '@owlat/email-builder';
import { splitAnswerBody } from '@owlat/shared/answerMode';
import { TEXT_LOOK, unmarkDesignText } from '../postboxDesignBody';
import { createDesignSync } from '../postboxDesignSync';

describe('the look of a text block made from written text', () => {
	it("is the builder's own default, so the design treats both alike", () => {
		const { html: _html, ...look } = createBlock('text', defaultTheme).content as { html?: string };
		expect({ ...TEXT_LOOK }).toEqual(look);
	});
});

describe('the body beside a design', () => {
	const text = (html: string) => ({
		id: 't',
		type: 'text' as const,
		content: { ...TEXT_LOOK, html },
	});
	const bodyOf = (...blocks: Parameters<ReturnType<typeof createDesignSync>>[0]['blocks']) =>
		createDesignSync()({ blocks, bodyHtml: '' }).bodyHtml;

	it('names a pasted picture inside a layout block, or the send would leave it out', () => {
		const container = createBlock('container', defaultTheme);
		const body = bodyOf({
			...container,
			content: { ...container.content, items: [text('<img src="cid:a1@owlat.inline">')] },
		} as typeof container);
		expect(body).toContain('data-inline-cid="a1@owlat.inline"');
	});

	// Text that reads as the start of the tail would be appended again on every pass.
	it.each([
		'<div class="gmail_quote">Quoted</div>',
		'<div class="gmail_quote gmail_quote_container">Quoted</div>',
		'<div class="GMAIL_QUOTE">Quoted</div>',
		'<div class="gmail_gmail_quote">Quoted</div>',
		'<div data-postbox-signature="true">Quoted</div>',
	])('keeps a quote pasted into the design out of the tail: %s', (html) => {
		const body = bodyOf(text(html));
		expect(body).toContain('Quoted');
		expect(splitAnswerBody(body)).toEqual({ fresh: body, tail: '' });
	});

	it('takes only words back into writing, not what stands for a picture or a line', () => {
		const container = createBlock('container', defaultTheme);
		const image = createBlock('image', defaultTheme);
		const picture = {
			...image,
			content: { ...image.content, src: 'https://example.com/a.png', alt: 'Logo' },
		} as typeof image;
		const body = bodyOf(text('<p>Hi</p>'), picture, createBlock('divider', defaultTheme), {
			...container,
			content: {
				...container.content,
				items: [picture, text('<p>Friday</p>')],
				// Nothing decides a condition here, so its words are kept.
				condition: { variable: 'plan', operator: 'exists' },
			},
		} as typeof container);
		expect(body).toContain('[Image: Logo]');
		expect(unmarkDesignText(body)).toBe('<p>Hi</p><p>Friday</p>');
	});

	it('keeps two blocks of bare text apart', () => {
		expect(bodyOf(text('One'), text('Two'))).toContain('<div>One</div><div>Two</div>');
	});
});

describe('text the design did not write', () => {
	const text = (id: string, html: string) => ({
		id,
		type: 'text' as const,
		content: { ...TEXT_LOOK, html },
	});
	const words = ({ blocks }: ReturnType<ReturnType<typeof createDesignSync>>) =>
		blocks.map((block) => (block.content as { html: string }).html);
	const saved = (...blocks: ReturnType<typeof text>[]) =>
		createDesignSync()({ blocks, bodyHtml: '' });

	it("comes back from the body when a design's blocks are gone", () => {
		const { bodyHtml } = saved(text('t1', '<p>My words</p>'));
		expect(words(createDesignSync()({ blocks: [], bodyHtml }))).toEqual(['<p>My words</p>']);
	});

	it('is taken in when it was added before the design had loaded', () => {
		const design = saved(text('t1', '<p>My words</p>'));
		const added = '<div><a href="https://example.com/s/1">plan.pdf</a></div>';
		const opened = createDesignSync()({ ...design, bodyHtml: `${design.bodyHtml}${added}` });
		expect(words(opened)).toEqual(['<p>My words</p>', added]);
		// Also when the design is left before it has loaded.
		expect(unmarkDesignText(`${design.bodyHtml}${added}`)).toBe(`<p>My words</p>${added}`);
	});

	it('replaces the written text when an earlier design is put back after a reopening', () => {
		const before = saved(text('t1', '<p>My words</p>')).bodyHtml;
		const sync = createDesignSync();
		const ai = sync({ blocks: [], bodyHtml: '<p>AI text</p>' });
		expect(words(sync({ ...ai, bodyHtml: before }))).toEqual(['<p>My words</p>']);
	});

	it('leaves a saved copy as it is when its blocks come with its words', () => {
		const sync = createDesignSync();
		sync(saved(text('t1', '<p>Mine</p>')));
		// Stored words that this version would write differently.
		const copy = {
			blocks: [text('t1', '<p>Theirs</p>')],
			bodyHtml: '<div data-postbox-design="true"><div>Theirs</div></div>',
		};
		expect(words(sync(copy))).toEqual(['<p>Theirs</p>']);
	});

	it('puts a saved design back whose AI draft came before it had loaded', () => {
		const design = saved(text('t1', '<p>Hi</p>'), text('t2', '<p>Bye</p>'));
		const sync = createDesignSync();
		const ai = sync({ ...design, bodyHtml: '<p>AI text</p>' });
		expect(words(sync({ ...ai, bodyHtml: design.bodyHtml }))).toEqual(['<p>Hi</p>', '<p>Bye</p>']);
	});

	it('puts a design back as it was, whatever was edited in place since', () => {
		const container = createBlock('container', defaultTheme);
		const layout = {
			...container,
			content: { ...container.content, items: [text('n1', '<p>Nested</p>')] },
		} as typeof container;
		const sync = createDesignSync();
		const design = sync({ blocks: [text('t1', '<p>Hi</p>'), layout], bodyHtml: '' });
		const ai = sync({ ...design, bodyHtml: '<p>AI text</p>' });
		// The builder changes nested lists in place.
		(layout.content as { items: unknown[] }).items.splice(0, 1);
		const back = sync({ ...ai, bodyHtml: design.bodyHtml });
		expect(JSON.stringify(back.blocks)).toContain('Nested');
		expect(back.bodyHtml).toBe(design.bodyHtml);
	});
});
