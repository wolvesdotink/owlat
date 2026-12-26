/**
 * Inbound tracker-privacy: remote images / tracking pixels are neutralized in
 * the body the agent pipeline assembles as LLM context.
 *
 * The agent reads EVERY inbound automatically. An HTML-only message (no
 * text/plain part) whose body reached the model verbatim would carry live
 * remote-image URLs — merely assembling them into the briefing is a privacy
 * hazard and a remote-resource-resolution vector. `inboundBodyForContext`
 * strips remote images (keeping inline `data:`/`cid:` content); the full
 * `contextRetrievalStep.execute` briefing never carries a remote pixel src.
 * Convex query/action/mutation seams are mocked — no live backend, no network.
 */

import { describe, it, expect } from 'vitest';
import { makeStepCtx } from '../../__tests__/stepCtx';
import type { Id } from '../../../../_generated/dataModel';
import { contextRetrievalStep, inboundBodyForContext } from '../index';

const messageId = 'msg_pixel' as Id<'inboundMessages'>;
const input = { inboundMessageId: messageId };

const REMOTE_PIXEL = '<img src="https://tracker.evil/open.gif?u=abc" width="1" height="1" alt="">';
const INLINE_CID = '<img src="cid:logo@corp" alt="logo">';

/** Minimal ctx serving an HTML-only inbound; retrieval legs return empty. */
function makeCtx(message: Record<string, unknown>) {
	return makeStepCtx<Parameters<typeof contextRetrievalStep.execute>[0]>({
		queries: {
			getMessage: message,
			getContact: null,
			getRecentActivities: [],
			getThreadMessages: [],
			isGraphRetrievalEnabled: false,
			// knowledge/vectorCorpus: no table holds a vector, so no query embedding.
			hasQueryableVectors: false,
		},
		actions: { knowledge: [], 'files/processing': [] },
	});
}

describe('inboundBodyForContext', () => {
	it('strips a remote tracking pixel from an HTML-only body', async () => {
		const body = await inboundBodyForContext(
			{
				textBody: null,
				htmlBody: `<p>Hello</p>${REMOTE_PIXEL}`,
			},
			null
		);
		expect(body).toContain('<p>Hello</p>');
		expect(body).not.toContain('tracker.evil');
		expect(body).not.toContain('<img');
	});

	it('keeps inline cid: content while stripping remote images', async () => {
		const body = await inboundBodyForContext(
			{
				textBody: null,
				htmlBody: `${INLINE_CID}${REMOTE_PIXEL}`,
			},
			null
		);
		expect(body).toContain('cid:logo@corp');
		expect(body).not.toContain('tracker.evil');
	});

	it('strips remote references outside <img src> and keeps hidden text hidden', async () => {
		const body = await inboundBodyForContext(
			{
				textBody: null,
				htmlBody:
					'<p>Hello</p><img srcset="https://tracker.evil/a 2x"><picture><source srcset="//tracker.evil/b"></picture>' +
					'<div style="background:url(https://tracker.evil/c);display:none">HIDDENPAYLOAD</div>',
			},
			null
		);
		expect(body).toContain('<p>Hello</p>');
		expect(body).not.toContain('tracker.evil');
		expect(body).not.toContain('HIDDENPAYLOAD');
	});

	it('keeps text hidden whose hiding tag the image strip drops', async () => {
		for (const htmlBody of [
			'<p>Hi</p><svg></svg><![CDATA[><div style="display:none">]]>HIDDENPAYLOAD</div>',
			'<p>Hi</p><select><title><option hidden></title>HIDDENPAYLOAD</select>',
		]) {
			const body = await inboundBodyForContext({ textBody: null, htmlBody }, null);
			expect(body, htmlBody).toContain('<p>Hi</p>');
			expect(body, htmlBody).not.toContain('HIDDENPAYLOAD');
		}
	});

	it('prefers the plain-text part verbatim (no images to strip)', async () => {
		const body = await inboundBodyForContext(
			{
				textBody: 'Plain text body',
				htmlBody: REMOTE_PIXEL,
			},
			null
		);
		expect(body).toBe('Plain text body');
	});

	it('removes hidden elements from an HTML-only body', async () => {
		const body = await inboundBodyForContext(
			{
				textBody: null,
				htmlBody: '<p>Real</p><span style="display:none">HIDDENPAYLOAD</span>',
			},
			null
		);
		expect(body).toContain('Real');
		expect(body).not.toContain('HIDDENPAYLOAD');
	});

	it('keeps markup quoted in a plain-text body, which a reader sees as written', async () => {
		const text = 'To hide it, use <template> in Vue.\n\nThe rest of this text is VISIBLE.';
		expect(await inboundBodyForContext({ textBody: text, htmlBody: null }, null)).toBe(text);
	});

	it('returns undefined when neither body part is present', async () => {
		expect(await inboundBodyForContext({ textBody: null, htmlBody: null }, null)).toBeUndefined();
	});
});

describe('contextRetrievalStep.execute — inbound remote-resource neutralization', () => {
	it('does not carry a remote pixel src into the assembled briefing', async () => {
		const ctx = makeCtx({
			from: 'sender@example.com',
			to: 'me@hl.camp',
			subject: 'Newsletter',
			// HTML-only: no text/plain part, so the HTML body is what reaches context.
			htmlBody: `<p>Weekly update</p>${INLINE_CID}${REMOTE_PIXEL}`,
			receivedAt: Date.now(),
		});

		const { output } = await contextRetrievalStep.execute(ctx, input);

		// The remote pixel URL never reaches the model context...
		expect(output.context).not.toContain('tracker.evil');
		// ...while real, inline, and non-image content survives.
		expect(output.context).toContain('Weekly update');
		expect(output.context).toContain('cid:logo@corp');
	});
});
