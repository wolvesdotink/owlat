import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Id } from '@owlat/api/dataModel';
import { createTestI18n } from '~/__tests__/i18n';
import type { EmailImageResult } from '~/utils/emailImage';

/**
 * Which file of a library picture an email gets, and when a copy is made. The
 * drawing itself is tested in Chrome (`__tests__/browser/emailImage`).
 */

const toEmailImage = vi.hoisted(() => vi.fn<() => Promise<EmailImageResult>>());
vi.mock('~/utils/emailImage', () => ({ toEmailImage }));
vi.mock('@owlat/api', () => ({
	api: {
		storage: { files: { generateUploadUrl: 'generateUploadUrl' } },
		workspaces: { mediaAssets: { setEmailCopy: 'setEmailCopy' } },
	},
}));

import { useEmailImageCopy, type LibraryPicture } from '../useEmailImageCopy';

const i18n = createTestI18n();
const showToast = vi.fn();
const setEmailCopy = vi.fn();
const fetchMock = vi.fn();
let canManage = true;

const picture = (overrides: Partial<LibraryPicture> = {}): LibraryPicture => ({
	url: 'https://files.example.com/logo',
	storageId: 'original' as Id<'_storage'>,
	mediaAssetId: 'asset' as Id<'mediaAssets'>,
	filename: 'logo.svg',
	mimeType: 'image/svg+xml',
	...overrides,
});
const ORIGINAL = {
	url: 'https://files.example.com/logo',
	storageId: 'original',
	mediaAssetId: 'asset',
};
const COPY = { url: 'https://files.example.com/copy', storageId: 'copy' };

beforeEach(() => {
	canManage = true;
	showToast.mockReset();
	setEmailCopy.mockReset().mockResolvedValue({ ok: true, result: COPY });
	toEmailImage.mockReset().mockResolvedValue({
		ok: true,
		file: new File(['png'], 'logo.png', { type: 'image/png' }),
		mimeType: 'image/png',
		width: 1600,
		height: 400,
	});
	fetchMock
		.mockReset()
		.mockImplementation(async (_url: string, init?: RequestInit) =>
			init?.method === 'POST'
				? new Response(JSON.stringify({ storageId: 'copy' }))
				: new Response('<svg/>')
		);
	vi.stubGlobal('fetch', fetchMock);
	vi.stubGlobal('useI18n', () => i18n.global);
	vi.stubGlobal('useToast', () => ({ showToast }));
	vi.stubGlobal('usePermissions', () => ({ can: () => canManage }));
	vi.stubGlobal('useBackendOperation', (name: string) => ({
		run:
			name === 'setEmailCopy'
				? setEmailCopy
				: async () => ({ ok: true, result: 'https://upload.example' }),
	}));
});

describe('useEmailImageCopy', () => {
	it('uses a PNG as it is', async () => {
		const png = picture({ mimeType: 'image/png' });
		expect(await useEmailImageCopy().toEmailPicture(png)).toEqual(ORIGINAL);
		expect(toEmailImage).not.toHaveBeenCalled();
	});

	it('uses the copy a picture already has, for any member, without converting again', async () => {
		canManage = false;
		const result = await useEmailImageCopy().toEmailPicture(
			picture({ emailCopy: COPY as LibraryPicture['emailCopy'] })
		);
		expect(result).toEqual({ ...COPY, mediaAssetId: 'asset' });
		expect(toEmailImage).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('converts an earlier upload from its stored bytes and saves the copy on it', async () => {
		const result = await useEmailImageCopy().toEmailPicture(picture());
		expect(result).toEqual({ ...COPY, mediaAssetId: 'asset' });
		expect(toEmailImage).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'image/svg+xml' }),
			'logo.svg'
		);
		expect(setEmailCopy).toHaveBeenCalledWith({
			assetId: 'asset',
			storageId: 'copy',
			mimeType: 'image/png',
			width: 1600,
			height: 400,
		});
		expect(showToast).not.toHaveBeenCalled();
	});

	it('converts several one after the other', async () => {
		const finish: Array<() => void> = [];
		toEmailImage.mockImplementation(
			() =>
				new Promise((resolve) => finish.push(() => resolve({ ok: false, reason: 'unreadable' })))
		);
		const source = new Blob(['<svg/>']);
		const done = useEmailImageCopy().addEmailCopies([
			{ picture: picture({ filename: 'a.svg' }), source },
			{ picture: picture({ filename: 'b.svg' }), source },
		]);
		await vi.waitFor(() => expect(finish).toHaveLength(1));
		expect(toEmailImage).toHaveBeenCalledTimes(1);
		finish[0]!();
		await vi.waitFor(() => expect(finish).toHaveLength(2));
		finish[1]!();
		await done;
		expect(showToast).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/^2 pictures/),
			'warning'
		);
	});

	it.each([
		['refusal', () => setEmailCopy.mockResolvedValue({ ok: false })],
		['lost connection', () => fetchMock.mockRejectedValue(new TypeError('offline'))],
	])('stops at the first %s and says once how many have no copy', async (_case, arrange) => {
		arrange();
		const source = new Blob(['<svg/>']);
		await useEmailImageCopy().addEmailCopies([
			{ picture: picture({ filename: 'a.svg' }), source },
			{ picture: picture({ filename: 'photo.png', mimeType: 'image/png' }), source },
			{ picture: picture({ filename: 'b.svg' }), source },
			{ picture: picture({ filename: 'c.svg' }), source },
		]);
		expect(toEmailImage).toHaveBeenCalledTimes(1);
		expect(showToast).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/^3 pictures/),
			'warning'
		);
	});

	it('does not fetch back what was just uploaded', async () => {
		const file = new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' });
		await useEmailImageCopy().toEmailPicture(picture(), file);
		expect(toEmailImage).toHaveBeenCalledWith(file, 'logo.svg');
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it.each([
		['is animated', () => toEmailImage.mockResolvedValue({ ok: false, reason: 'animated' }), /GIF/],
		[
			'cannot be read',
			() => toEmailImage.mockResolvedValue({ ok: false, reason: 'unreadable' }),
			/PNG or JPEG/,
		],
		[
			'cannot be fetched',
			() => fetchMock.mockRejectedValue(new TypeError('offline')),
			/PNG or JPEG/,
		],
		['cannot be saved', () => setEmailCopy.mockResolvedValue({ ok: false }), /PNG or JPEG/],
		['may not be changed by this member', () => (canManage = false), /PNG or JPEG/],
	])('uses a picture that %s as it is, and says so', async (_case, arrange, message) => {
		arrange();
		expect(await useEmailImageCopy().toEmailPicture(picture())).toEqual(ORIGINAL);
		expect(showToast).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(message), 'warning');
	});
});
