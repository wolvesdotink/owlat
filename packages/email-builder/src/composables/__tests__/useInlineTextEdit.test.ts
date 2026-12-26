// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import { computed } from 'vue';
import { useInlineTextEdit } from '../useInlineTextEdit';
import type { EditorBlock } from '../../types';

function textBlock(id: string, html: string): EditorBlock {
	return {
		id,
		type: 'text',
		content: { html, blockType: 'paragraph', fontSize: 16, textColor: '#000' },
	};
}

/**
 * Belt-and-suspenders sanitization on save (P0-1): contenteditable output is
 * scrubbed in `exitInlineEdit` before it is persisted, so a pasted
 * `<img onerror=…>` / `<script>` never reaches storage. (The renderer
 * sanitizes again at the email boundary; the in-canvas preview sanitizes on
 * read.)
 */
describe('useInlineTextEdit.exitInlineEdit — sanitizes before save', () => {
	function setup(initialHtml: string, editorHtml: string, keepsPictures?: boolean) {
		const block = textBlock('b1', initialHtml);
		const activeBlock = computed<EditorBlock | null>(() => block);
		const onUpdate = vi.fn();
		const onDeleteBlock = vi.fn();

		const edit = useInlineTextEdit({ activeBlock, onUpdate, onDeleteBlock, keepsPictures });
		edit.enterInlineEdit('b1');

		const el = document.createElement('div');
		el.innerHTML = editorHtml;
		edit.inlineEditorRef.value = { el };

		return { edit, onUpdate, onDeleteBlock, el };
	}

	it('strips event-handler attributes (onerror) from saved HTML', () => {
		const { edit, onUpdate } = setup('<p>x</p>', '<p>hi</p><img src="x" onerror="alert(1)">');
		edit.exitInlineEdit();

		expect(onUpdate).toHaveBeenCalledTimes(1);
		const savedHtml = onUpdate.mock.calls[0]![2] as string;
		expect(savedHtml).not.toContain('onerror');
		expect(savedHtml).not.toContain('alert(1)');
		expect(savedHtml).toContain('hi');
	});

	it('strips <script> from saved HTML', () => {
		const { edit, onUpdate } = setup('<p>x</p>', '<p>hi</p><script>alert(1)</script>');
		edit.exitInlineEdit();

		const savedHtml = onUpdate.mock.calls[0]![2] as string;
		expect(savedHtml).not.toContain('<script');
		expect(savedHtml).not.toContain('alert(1)');
	});

	it('preserves benign formatting and {{variable}} placeholders', () => {
		const { edit, onUpdate } = setup(
			'<p>x</p>',
			'<p><strong>Hi</strong> <span class="variable-tag" data-variable="firstName">{{firstName}}</span></p>'
		);
		edit.exitInlineEdit();

		const savedHtml = onUpdate.mock.calls[0]![2] as string;
		expect(savedHtml).toContain('<strong>Hi</strong>');
		expect(savedHtml).toContain('{{firstName}}');
		expect(savedHtml).toContain('variable-tag');
	});

	it('strips javascript: links from saved HTML', () => {
		const { edit, onUpdate } = setup('<p>x</p>', '<p><a href="javascript:alert(1)">x</a></p>');
		edit.exitInlineEdit();

		const savedHtml = onUpdate.mock.calls[0]![2] as string;
		expect(savedHtml).toContain('x');
		expect(savedHtml).not.toContain('javascript:');
	});

	it('keeps variable chip attributes on saved HTML', () => {
		const { edit, onUpdate } = setup(
			'<p>x</p>',
			'<p>Hi <span class="variable-tag" contenteditable="false" data-variable="firstName">{{firstName}}</span></p>'
		);
		edit.exitInlineEdit();

		const savedHtml = onUpdate.mock.calls[0]![2] as string;
		expect(savedHtml).toContain('data-variable="firstName"');
		expect(savedHtml).toContain('contenteditable="false"');
	});

	it('still auto-deletes empty blocks (sanitization does not change emptiness handling)', () => {
		const { edit, onUpdate, onDeleteBlock } = setup('<p>x</p>', '<br>');
		edit.exitInlineEdit();

		expect(onDeleteBlock).toHaveBeenCalledWith('b1');
		expect(onUpdate).not.toHaveBeenCalled();
	});

	it.each([
		['keeps', true, 0],
		['deletes', undefined, 1],
	])('%s a block that holds only a picture (keepsPictures: %s)', (_verb, keeps, deleted) => {
		const { edit, onDeleteBlock } = setup('<p>x</p>', '<img src="https://e.com/a.png">', keeps);
		edit.exitInlineEdit();
		expect(onDeleteBlock).toHaveBeenCalledTimes(deleted);
	});
});

/**
 * Closing the inline editor without typing commits nothing. Rewriting the
 * block with its own HTML used to count as an edit, so a host holding a newer
 * server copy back while the editor was open saw unsaved work and could not
 * follow it.
 */
describe('useInlineTextEdit.exitInlineEdit — no change, no commit', () => {
	function setup(blockHtml: string, editorHtml: string) {
		const activeBlock = computed<EditorBlock | null>(() => textBlock('b1', blockHtml));
		const onUpdate = vi.fn();
		const edit = useInlineTextEdit({ activeBlock, onUpdate });
		edit.enterInlineEdit('b1');
		const el = document.createElement('div');
		el.innerHTML = editorHtml;
		edit.inlineEditorRef.value = { el };
		return { edit, onUpdate };
	}

	it('does not rewrite the block when the text is what it already holds', () => {
		const { edit, onUpdate } = setup('<p>Loaded</p>', '<p>Loaded</p>');
		edit.exitInlineEdit();

		expect(onUpdate).not.toHaveBeenCalled();
		expect(edit.isInlineEditing.value).toBe(false);
	});

	it('leaves bold and italic stored under the older tags alone until the text changes', () => {
		const old = '<p><b>Bold</b>, <i>italic</i> and <br />so on</p>';
		const untouched = setup(old, old);
		untouched.edit.exitInlineEdit();
		expect(untouched.onUpdate).not.toHaveBeenCalled();

		const typed = setup(old, old.replace('so on', 'more'));
		typed.edit.exitInlineEdit();
		expect(typed.onUpdate).toHaveBeenCalledWith(
			'b1',
			'html',
			'<p><strong>Bold</strong>, <em>italic</em> and <br />more</p>'
		);
	});

	it('commits typed text', () => {
		const { edit, onUpdate } = setup('<p>Loaded</p>', '<p>Loaded and typed</p>');
		edit.exitInlineEdit();

		expect(onUpdate).toHaveBeenCalledWith('b1', 'html', '<p>Loaded and typed</p>');
	});
});

describe('useInlineTextEdit.syncInlineEdit', () => {
	it('writes the sanitized text and keeps the editor open', () => {
		const activeBlock = computed<EditorBlock | null>(() => textBlock('b1', '<p>Loaded</p>'));
		const onUpdate = vi.fn();
		const edit = useInlineTextEdit({ activeBlock, onUpdate });
		edit.syncInlineEdit();
		expect(onUpdate).not.toHaveBeenCalled();

		edit.enterInlineEdit('b1');
		const el = document.createElement('div');
		el.innerHTML = '<p>Typed</p><script>alert(1)</script>';
		edit.inlineEditorRef.value = { el };
		edit.syncInlineEdit();

		expect(onUpdate.mock.calls).toEqual([['b1', 'html', '<p>Typed</p>']]);
		expect(edit.isInlineEditing.value).toBe(true);
	});
});

describe('useInlineTextEdit.openLinkDialog — editing a link', () => {
	it('offers the href as written, so a variable link reopens unchanged', () => {
		const block = textBlock('b1', '<p>x</p>');
		const activeBlock = computed<EditorBlock | null>(() => block);
		const edit = useInlineTextEdit({ activeBlock, onUpdate: vi.fn() });
		edit.enterInlineEdit('b1');
		const el = document.createElement('div');
		el.innerHTML = `<p><a href="{{target|'https://example.com/default'}}">link</a></p>`;
		document.body.append(el);
		edit.inlineEditorRef.value = { el };
		const range = document.createRange();
		range.selectNodeContents(el.querySelector('a')!.firstChild!);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);

		edit.openLinkDialog();

		expect(edit.linkDialogIsEditing.value).toBe(true);
		expect(edit.linkDialogInitialUrl.value).toBe("{{target|'https://example.com/default'}}");
		el.remove();
	});
});
