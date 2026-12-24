import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { usePostboxComposerHandoff } from '../usePostboxComposerHandoff';

function handoff(body: { html?: string; blocks?: unknown[]; attachments?: number }) {
	return usePostboxComposerHandoff({
		draftId: ref(null),
		toAddresses: ref([]),
		bodyHtml: ref(body.html ?? ''),
		bodyBlocks: ref(body.blocks ?? []),
		attachmentCount: () => body.attachments ?? 0,
		discard: vi.fn(async () => undefined),
		emitDiscarded: vi.fn(),
		emitDraftId: vi.fn(),
	});
}

describe('usePostboxComposerHandoff snapshot', () => {
	it.each([
		['nothing', {}, false],
		['written text', { html: '<p>Hello</p>' }, true],
		['an attachment', { attachments: 1 }, true],
		['a design', { blocks: [{ id: 'b1' }] }, true],
	])('a draft with %s has content: %s', (_, body, expected) => {
		expect(handoff(body).snapshot().hasContent).toBe(expected);
	});
});
