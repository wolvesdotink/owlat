// @vitest-environment happy-dom

import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import { defaultTheme } from '../../../defaults';
import { EmailBuilderHandlersKey } from '../../../composables/useEmailBuilderHandlers';
import { pictureIdentityKeys } from '@owlat/shared/blockPictures';
import { createBlock } from '../../../utils/blocks';
import { getSchema } from '../../../schema';
import { imageSchema } from '../../../schema/definitions/image';
import type { PropertyField as PropertyFieldSchema } from '../../../schema/types';
import type {
	BlockType,
	EditorBlock,
	EmailBuilderHandlers,
	ImageBlockContent,
} from '../../../types';
import PropertyField from '../PropertyField.vue';
import ImageField from '../fields/ImageField.vue';

const imageBlock: EditorBlock = {
	id: 'image-1',
	type: 'image',
	content: {
		src: '',
		alt: '',
		width: 100,
		align: 'center',
	} as ImageBlockContent,
};

function actualImageProperty(key: 'src' | 'darkSrc') {
	const field = imageSchema.groups
		.flatMap((group) => group.fields)
		.find((item) => item.key === key);
	if (!field) throw new Error(`Missing ${key} image property`);
	return field;
}

describe('image property storage identity', () => {
	it('persists a library selection URL and storage ID through the real image field', async () => {
		const pickFromMediaLibrary = vi.fn();
		const handlers: EmailBuilderHandlers = {
			uploadImage: vi.fn(),
			pickFromMediaLibrary,
		};
		const wrapper = mount(ImageField, {
			props: { value: '' },
			global: {
				provide: {
					[EmailBuilderHandlersKey as symbol]: handlers,
				},
			},
		});

		await wrapper.get('button[aria-label="Browse or upload images"]').trigger('click');
		const select = pickFromMediaLibrary.mock.calls[0]![0]!;
		select({
			url: 'https://capability.example/library-image',
			storageId: 'storage-library-1',
			mediaAssetId: 'asset-library-1',
		});
		await nextTick();

		expect(wrapper.emitted('select')).toEqual([
			[
				{
					url: 'https://capability.example/library-image',
					storageId: 'storage-library-1',
					mediaAssetId: 'asset-library-1',
				},
			],
		]);
		expect(wrapper.emitted('update')).toBeUndefined();
	});

	it('keeps storage identity in the direct-upload selection result', async () => {
		const file = new File(['image bytes'], 'photo.png', { type: 'image/png' });
		const uploadImage = vi.fn().mockResolvedValue({
			url: 'https://capability.example/uploaded-image',
			storageId: 'storage-upload-1',
			mediaAssetId: 'asset-upload-1',
		});
		const wrapper = mount(ImageField, {
			props: { value: '' },
			global: {
				provide: {
					[EmailBuilderHandlersKey as symbol]: { uploadImage },
				},
			},
		});
		const input = wrapper.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', { value: [file] });

		await input.trigger('change');
		await flushPromises();

		expect(uploadImage).toHaveBeenCalledWith(file);
		expect(wrapper.emitted('select')).toEqual([
			[
				{
					url: 'https://capability.example/uploaded-image',
					storageId: 'storage-upload-1',
					mediaAssetId: 'asset-upload-1',
				},
			],
		]);
	});

	it.each([
		{
			sourceKey: 'src' as const,
			storageKey: 'storageId',
			assetKey: 'mediaAssetId',
			storageId: 'storage-primary-1',
		},
		{
			sourceKey: 'darkSrc' as const,
			storageKey: 'darkStorageId',
			assetKey: 'darkMediaAssetId',
			storageId: 'storage-dark-1',
		},
	])(
		'writes and clears $storageKey through the real $sourceKey property schema',
		async ({ sourceKey, storageKey, assetKey, storageId }) => {
			const wrapper = shallowMount(PropertyField, {
				props: {
					field: actualImageProperty(sourceKey),
					value: '',
					block: imageBlock,
					theme: defaultTheme,
				},
			});
			const imageField = wrapper.findComponent(ImageField);

			imageField.vm.$emit('select', {
				url: `https://capability.example/${sourceKey}`,
				storageId,
				mediaAssetId: `asset-${sourceKey}`,
			});
			await nextTick();

			expect(wrapper.emitted('update')).toEqual([[`https://capability.example/${sourceKey}`]]);
			expect(wrapper.emitted('update-keyed')).toEqual([
				[storageKey, storageId],
				[assetKey, `asset-${sourceKey}`],
			]);

			imageField.vm.$emit('update', `https://images.example/manual-${sourceKey}.png`);
			await nextTick();

			expect(wrapper.emitted('update')?.at(-1)).toEqual([
				`https://images.example/manual-${sourceKey}.png`,
			]);
			expect(wrapper.emitted('update-keyed')?.slice(-2)).toEqual([
				[storageKey, undefined],
				[assetKey, undefined],
			]);
		}
	);
});

const PICKED = {
	url: 'https://capability.example/library-picture',
	storageId: 'storage-library-1',
	mediaAssetId: 'asset-library-1',
};

function schemaField(type: BlockType, key: string): PropertyFieldSchema {
	const field = getSchema(type)!
		.groups.flatMap((group) => group.fields)
		.find((item) => item.key === key);
	if (!field) throw new Error(`Missing ${type}.${key}`);
	return field;
}

/** A block's real property, with a media library that hands over `PICKED`. */
function mountField(
	type: BlockType,
	key: string,
	value: unknown,
	handlers: EmailBuilderHandlers = { pickFromMediaLibrary: (onSelect) => onSelect(PICKED) }
) {
	return mount(PropertyField, {
		props: {
			field: schemaField(type, key),
			value,
			block: createBlock(type, defaultTheme),
			theme: defaultTheme,
		},
		global: { provide: { [EmailBuilderHandlersKey as symbol]: handlers } },
	});
}

describe('picture fields of the other blocks', () => {
	it.each([
		['hero', 'backgroundImage', 'Background Image', 'backgroundImage'],
		['container', 'backgroundImage', 'Background Image', 'backgroundImage'],
		['list', 'iconUrl', 'Custom Icon', 'icon'],
		['video', 'thumbnailUrl', 'Thumbnail', 'thumbnail'],
	] as const)(
		'%s.%s takes a picture from the library or a typed address',
		async (type, key, name, id) => {
			const wrapper = mountField(type, key, '');
			await wrapper.get(`button[aria-label="Browse or upload images: ${name}"]`).trigger('click');
			expect(wrapper.emitted('update')).toEqual([[PICKED.url]]);
			expect(wrapper.emitted('update-keyed')).toEqual([
				[`${id}StorageId`, PICKED.storageId],
				[`${id}MediaAssetId`, PICKED.mediaAssetId],
			]);

			await wrapper.get(`input[aria-label="${name}"]`).setValue('https://example.com/{{picture}}');
			expect(wrapper.emitted('update')?.at(-1)).toEqual(['https://example.com/{{picture}}']);
			expect(wrapper.emitted('update-keyed')?.slice(-2)).toEqual([
				[`${id}StorageId`, undefined],
				[`${id}MediaAssetId`, undefined],
			]);
		}
	);

	it('adds a picked srcset picture with its size and previews the first address', async () => {
		const wrapper = mountField(
			'image',
			'srcset',
			'https://example.com/a.png, https://example.com/b.png 2x'
		);
		expect(wrapper.get('img').attributes('src')).toBe('https://example.com/a.png');
		await wrapper.get('button[aria-label="Browse or upload images: Srcset"]').trigger('click');
		expect(wrapper.emitted('update')).toEqual([[`${PICKED.url} 2x`]]);
		expect(wrapper.emitted('update-keyed')).toEqual([
			['srcsetStorageId', PICKED.storageId],
			['srcsetMediaAssetId', PICKED.mediaAssetId],
		]);
	});

	it.each([
		{
			type: 'carousel',
			key: 'images',
			items: [
				{ src: 'https://example.com/1.png', alt: 'One' },
				{ src: 'https://example.com/2.png', alt: 'Two' },
			],
			field: 'Image',
			picked: { src: PICKED.url, storageId: PICKED.storageId, mediaAssetId: PICKED.mediaAssetId },
			source: 'src',
			storage: 'storageId',
		},
		{
			type: 'carousel',
			key: 'images',
			items: [{ src: 'a' }, { src: 'b' }],
			field: 'Thumbnail',
			picked: {
				thumbnailSrc: PICKED.url,
				thumbnailStorageId: PICKED.storageId,
				thumbnailMediaAssetId: PICKED.mediaAssetId,
			},
			source: 'thumbnailSrc',
			storage: 'thumbnailStorageId',
		},
		{
			type: 'social',
			key: 'links',
			items: [
				{ platform: 'github', url: 'https://example.com/a', enabled: true },
				{ platform: 'mastodon', url: 'https://example.com/b', enabled: true },
			],
			field: 'Custom Icon',
			picked: {
				iconUrl: PICKED.url,
				iconStorageId: PICKED.storageId,
				iconMediaAssetId: PICKED.mediaAssetId,
			},
			source: 'iconUrl',
			storage: 'iconStorageId',
		},
		{
			type: 'social',
			key: 'links',
			items: [
				{ platform: 'github', url: 'https://example.com/a', enabled: true },
				{ platform: 'mastodon', url: 'https://example.com/b', enabled: true },
			],
			field: 'Dark Mode Icon',
			picked: {
				darkIconUrl: PICKED.url,
				darkIconStorageId: PICKED.storageId,
				darkIconMediaAssetId: PICKED.mediaAssetId,
			},
			source: 'darkIconUrl',
			storage: 'darkIconStorageId',
		},
	] as const)('$type items: $field goes to the item it belongs to', async (row) => {
		const wrapper = mountField(row.type, row.key, row.items);
		const [first, second] = row.items;
		await wrapper
			.get(`button[aria-label="Browse or upload images: ${row.field}, item 2"]`)
			.trigger('click');
		const picked = { ...second, ...row.picked };
		expect(wrapper.emitted('update')).toEqual([[[first, picked]]]);

		await wrapper.setProps({ value: [first, picked] });
		await wrapper
			.get(`input[aria-label="${row.field}, item 2"]`)
			.setValue('https://example.com/typed.png');
		const typed = (wrapper.emitted('update')!.at(-1)![0] as Record<string, unknown>[])[1]!;
		expect(typed[row.source]).toBe('https://example.com/typed.png');
		expect(typed[row.storage]).toBeUndefined();
	});

	it('is a plain address field where the host has no picker', () => {
		const wrapper = mountField('hero', 'backgroundImage', '', {});
		expect(wrapper.find('button').exists()).toBe(false);
		expect(wrapper.text()).toBe('Background Image');
		expect(wrapper.find('input[type="text"]').exists()).toBe(true);
	});

	it('shows no broken preview for an address with a variable', () => {
		const wrapper = mountField('hero', 'backgroundImage', 'https://example.com/{{city}}.png');
		expect(wrapper.find('img').exists()).toBe(false);
	});

	it('stores the library identity of every picture field', () => {
		const types = ['image', 'hero', 'container', 'carousel', 'list', 'video', 'social'] as const;
		const pictures = types.flatMap((type) =>
			getSchema(type)!
				.groups.flatMap((group) => group.fields)
				.flatMap((field) => field.itemSchema ?? [field])
				.filter((field) => field.type === 'image')
		);
		expect(pictures).toHaveLength(11);
		for (const field of pictures) expect(pictureIdentityKeys(field.key), field.key).toBeDefined();
	});
});
