import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { withSetup } from '~/__tests__/withSetup';

vi.mock('@owlat/api', () => ({
	api: { workspaces: { brandKit: { logosWithoutEmailCopy: 'logosWithoutEmailCopy' } } },
}));

import { useBrandLogoCopies } from '../useBrandLogoCopies';

const logo = (mediaAssetId: string) => ({ mediaAssetId, filename: 'logo.webp' });
const pending = ref<ReturnType<typeof logo>[] | undefined>();
const addEmailCopies = vi.fn();

beforeEach(() => {
	pending.value = undefined;
	addEmailCopies.mockReset().mockResolvedValue(undefined);
	vi.stubGlobal('useOrganizationQuery', () => ({ data: pending }));
	vi.stubGlobal('useEmailImageCopy', () => ({ addEmailCopies }));
});

describe('useBrandLogoCopies', () => {
	it('converts the logos the kit was opened with, and leaves later picks to the picker', async () => {
		withSetup(() => useBrandLogoCopies());
		pending.value = [logo('light')];
		await nextTick();
		// The picker has converted this one, or said why it could not.
		pending.value = [logo('light'), logo('dark')];
		await nextTick();
		expect(addEmailCopies.mock.calls).toEqual([[[{ picture: logo('light') }]]]);
	});
});
