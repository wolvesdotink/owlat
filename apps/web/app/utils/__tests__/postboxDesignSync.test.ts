import { describe, expect, it } from 'vitest';
import { createBlock, defaultTheme } from '@owlat/email-builder';
import { createDesignSync, TEXT_LOOK } from '../postboxDesignSync';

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

	it('keeps a quote pasted into the design out of the tail', () => {
		const body = bodyOf(text('<div class="gmail_quote">Quoted</div>'));
		expect(body).toContain('Quoted');
		expect(body).not.toContain('gmail_quote');
	});

	it('keeps two blocks of bare text apart', () => {
		expect(bodyOf(text('One'), text('Two'))).toContain('<div>One</div><div>Two</div>');
	});
});
