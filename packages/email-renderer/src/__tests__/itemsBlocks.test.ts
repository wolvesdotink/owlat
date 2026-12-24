/**
 * Container and hero both hold an `items` list and share one plaintext walker
 * (blocks/_items.ts), so both drop empty children the same way.
 */
import { describe, it, expect } from 'vitest';
import type { ContainerItem, EditorBlock } from '@owlat/shared';
import { renderPlainText } from '../plaintext';

const text = (id: string, body: string): ContainerItem =>
	({
		id,
		type: 'text',
		content: { html: `<p>${body}</p>`, blockType: 'paragraph', fontSize: 16, textColor: '#333' },
	}) as unknown as ContainerItem;

// A list without items renders nothing in plaintext.
const emptyList: ContainerItem = {
	id: 'empty',
	type: 'list',
	content: { items: [], listType: 'bullet', fontSize: 16, textColor: '#333' },
} as unknown as ContainerItem;

const container = (content: Record<string, unknown>): EditorBlock =>
	({
		id: 'c',
		type: 'container',
		content: { items: [], maxWidth: 100, ...content },
	}) as unknown as EditorBlock;

const hero = (content: Record<string, unknown>): EditorBlock =>
	({
		id: 'h',
		type: 'hero',
		content: {
			backgroundImage: '',
			backgroundPosition: 'center',
			backgroundSize: 'cover',
			height: 400,
			mode: 'fixed-height',
			verticalAlign: 'middle',
			items: [],
			...content,
		},
	}) as unknown as EditorBlock;

describe('items-block plaintext', () => {
	it('puts each non-empty container child on its own line', () => {
		expect(
			renderPlainText([container({ items: [text('a', 'Alpha'), emptyList, text('b', 'Beta')] })])
		).toBe('Alpha\nBeta');
	});

	it('walks hero children the same way', () => {
		expect(
			renderPlainText([hero({ items: [text('a', 'Welcome'), emptyList, text('b', 'Friend')] })])
		).toBe('Welcome\nFriend');
	});
});
