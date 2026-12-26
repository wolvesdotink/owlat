// @vitest-environment happy-dom
//
// A setting that some mail clients show differently says so beside its field,
// from the compatibility data of the Block modules.
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { defaultTheme } from '../../../defaults';
import type { BlockType } from '../../../types';
import { createBlock } from '../../../utils/blocks';
import { getSchema } from '../../../schema';
import PropertyField from '../PropertyField.vue';

function hint(type: BlockType, key: string, value: unknown): string | undefined {
	const field = getSchema(type)!
		.groups.flatMap((group) => group.fields)
		.find((candidate) => candidate.key === key)!;
	const block = createBlock(type);
	const wrapper = mount(PropertyField, {
		props: { field, value, block, theme: defaultTheme },
	});
	const note = wrapper.find('[data-testid="field-compatibility"]');
	return note.exists() ? note.text() : undefined;
}

describe('the compatibility hint of a field', () => {
	it('names the clients that show the setting differently', () => {
		expect(hint('image', 'borderRadius', 8)).toMatch(
			/^Outlook \(Windows\): The corners stay square/
		);
		expect(hint('divider', 'style', 'dashed')).toMatch(/^Outlook \(Windows\): /);
		expect(hint('hero', 'backgroundSize', 'contain')).toMatch(
			/^Gmail \(iOS\), Gmail \(Android\), Outlook \(Windows\): /
		);
	});

	it.each<[BlockType, string, unknown]>([
		['image', 'borderRadius', undefined],
		['image', 'borderRadius', 0],
		['divider', 'style', 'solid'],
		['hero', 'backgroundSize', 'cover'],
	])('stays away while %s %s is %s, which every client shows', (type, key, value) => {
		expect(hint(type, key, value)).toBeUndefined();
	});

	it.each<[BlockType, string, unknown]>([
		['button', 'borderRadius', 20],
		['text', 'lineHeight', 2],
		['text', 'textTransform', 'uppercase'],
	])('stays away for %s %s, which the renderer or every client handles', (type, key, value) => {
		expect(hint(type, key, value)).toBeUndefined();
	});

	it.each<BlockType>(['text', 'button', 'menu'])(
		'names the font a %s falls back to where web fonts do not load',
		(type) => {
			expect(hint(type, 'fontFamily', "'Lora', Georgia, serif")).toBe(
				'Gmail, Outlook, Yahoo Mail, Samsung Email, ProtonMail, Thunderbird: Georgia is shown instead.'
			);
			expect(hint(type, 'fontFamily', 'Verdana, sans-serif')).toBeUndefined();
			expect(hint(type, 'fontFamily', '')).toBeUndefined();
		}
	);
});
