import { describe, it, expect } from 'vitest';
import type { EditorBlock, VideoBlockContent } from '@owlat/shared';
import { renderEmailHtml } from '../../../renderer';

const videoBlock = (content: Partial<VideoBlockContent> = {}): EditorBlock => ({
	id: 'video-1',
	type: 'video',
	content: {
		thumbnailUrl: 'https://example.com/thumb.jpg',
		videoUrl: 'https://example.com/watch',
		alt: 'Product tour',
		width: 100,
		align: 'center',
		paddingTop: 0,
		paddingRight: 0,
		paddingBottom: 0,
		paddingLeft: 0,
		...content,
	},
});

const render = (content?: Partial<VideoBlockContent>): string => {
	const html = renderEmailHtml([videoBlock(content)]);
	return html.slice(html.indexOf('<body'));
};
const forOutlook = (html: string): string =>
	html
		.replace(/<!--\[if !mso\]><!-->[\s\S]*?<!--<!\[endif\]-->/g, '')
		.replace(/<!--\[if mso\]>([\s\S]*?)<!\[endif\]-->/g, '$1');
const forOthers = (html: string): string =>
	html.replace(/<!--\[if mso\]>[\s\S]*?<!\[endif\]-->/g, '');

describe('video block', () => {
	it('uses nothing Gmail removes: no data: image, no position, no transform', () => {
		const html = forOthers(render());
		expect(html).not.toContain('data:');
		expect(html).not.toMatch(/position:\s*(absolute|relative)/);
		expect(html).not.toContain('transform:');
	});

	it('draws the thumbnail behind a play button inside one link', () => {
		const html = forOthers(render());
		expect(html).toContain('background-image:url(&quot;https://example.com/thumb.jpg&quot;)');
		const link = html.match(/<a [^>]*>[\s\S]*?<\/a>/)?.[0] ?? '';
		expect(link).toContain('href="https://example.com/watch"');
		expect(link).toContain('aria-label="Product tour"');
		expect(link).toContain('display:block');
		// 600px wide at 16:9 is 338px high: the 64px button leaves 137px, 22.83%, on each side.
		expect(link).toContain('padding:22.83% 0');
	});

	it('honours the play button colour and size', () => {
		const html = render({ playButtonColor: '#ff0000', playButtonSize: 80 });
		expect(forOthers(html)).toContain('width:80px;height:80px;');
		expect(forOthers(html)).toContain('background-color:#ff0000');
		expect(forOutlook(html)).toMatch(/<v:oval[^>]*width:80px;height:80px/);
		expect(forOutlook(html)).toContain('color="#ff0000"');
	});

	it('gives Outlook desktop a linked VML thumbnail with the button colour and its opacity', () => {
		const html = forOutlook(render({ playButtonColor: 'rgba(255, 0, 16, 0.5)' }));
		expect(html).toMatch(/<v:group[^>]*href="https:\/\/example\.com\/watch"/);
		expect(html).toContain('src="https://example.com/thumb.jpg"');
		expect(html).toContain('color="#ff0010" opacity="50%"');
		expect(html).not.toContain('<a ');
	});

	it('fits Outlook desktop inside the padding of the block', () => {
		const html = forOutlook(render({ paddingLeft: 20, paddingRight: 20 }));
		expect(html).toMatch(/<v:group[^>]*style="width:560px;height:315px/);
	});

	it('keeps a thumbnail URL inside its CSS string', () => {
		const html = forOthers(render({ thumbnailUrl: 'https://example.com/a.jpg");color:red;x:("' }));
		expect(html).not.toContain('&quot;);color:red');
	});

	it('keeps a token with a fallback intact for the send', () => {
		const html = forOthers(render({ thumbnailUrl: "{{thumb|'https://example.com/a.png'}}" }));
		expect(html).toContain('{{thumb|&#39;https://example.com/a.png&#39;}}');
	});
});
