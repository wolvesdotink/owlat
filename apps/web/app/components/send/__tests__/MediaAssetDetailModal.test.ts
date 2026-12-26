import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import MediaAssetDetailModal from '../MediaAssetDetailModal.vue';
import { createTestI18n, i18nStubs } from '~/__tests__/i18n';
import { installNuxtStubs, queryResult } from '~/__tests__/a11y';

const copy = vi.fn();
const toEmailPicture = vi.fn();

function render(mimeType: string) {
	installNuxtStubs({
		...i18nStubs,
		useConvexQuery: () => queryResult(undefined),
		useCopyToClipboard: () => ({ copy }),
		useConfirm: () => vi.fn(),
		useEmailImageCopy: () => ({ toEmailPicture }),
	});
	return mount(MediaAssetDetailModal, {
		props: {
			isAdmin: true,
			updateAsset: vi.fn(),
			deleteAssets: vi.fn(),
			asset: {
				_id: 'asset',
				url: 'https://files.example.com/original',
				storageId: 'original',
				filename: 'logo',
				mimeType,
				fileSize: 6,
				createdAt: 1,
			} as never,
		},
		global: {
			plugins: [createTestI18n()],
			mocks: { formatCompactFileSize: String },
			stubs: {
				UiModal: { template: '<div><slot /><slot name="footer" /></div>' },
				UiButton: { template: '<button type="button"><slot /></button>' },
				UiInput: true,
			},
		},
	});
}

beforeEach(() => {
	copy.mockReset().mockResolvedValue(true);
	toEmailPicture.mockReset().mockResolvedValue({ url: 'https://files.example.com/copy' });
});

describe('Copy URL in the media library', () => {
	const copyButton = (wrapper: ReturnType<typeof render>) =>
		wrapper.findAll('button').find((button) => button.text().includes('Copy URL'))!;

	it('gives the address of the copy, which it makes for a picture uploaded without one', async () => {
		const wrapper = render('image/webp');
		await copyButton(wrapper).trigger('click');
		await flushPromises();
		expect(toEmailPicture).toHaveBeenCalledWith(
			expect.objectContaining({ mediaAssetId: 'asset', mimeType: 'image/webp' })
		);
		expect(copy).toHaveBeenCalledExactlyOnceWith('https://files.example.com/copy');
	});

	it('copies nothing for a picture that is no longer open, and leaves the next one usable', async () => {
		const finish: Array<(picture: { url: string }) => void> = [];
		toEmailPicture.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));
		const wrapper = render('image/webp');
		await copyButton(wrapper).trigger('click');
		const first = wrapper.props('asset') as object;
		await wrapper.setProps({ asset: { ...first, _id: 'next' } as never });
		await copyButton(wrapper).trigger('click');
		finish[0]!({ url: 'https://files.example.com/first' });
		await flushPromises();
		expect(copy).not.toHaveBeenCalled();
		finish[1]!({ url: 'https://files.example.com/next' });
		await flushPromises();
		expect(copy).toHaveBeenCalledExactlyOnceWith('https://files.example.com/next');
	});

	it('makes the copy once, however often the address is copied', async () => {
		let finish!: (picture: { url: string }) => void;
		toEmailPicture.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		const wrapper = render('image/webp');
		await copyButton(wrapper).trigger('click');
		await copyButton(wrapper).trigger('click');
		finish({ url: 'https://files.example.com/copy' });
		await flushPromises();
		expect(toEmailPicture).toHaveBeenCalledTimes(1);

		await copyButton(wrapper).trigger('click');
		await flushPromises();
		expect(toEmailPicture).toHaveBeenCalledTimes(1);
		expect(copy.mock.calls).toEqual([
			['https://files.example.com/copy'],
			['https://files.example.com/copy'],
		]);
	});
});
