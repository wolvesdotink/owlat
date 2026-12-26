/**
 * Gives the brand kit's saved logos the PNG or JPEG copy emails use, where they
 * have none (useEmailImageCopy.ts). Every new email starts with the logo, so one
 * saved without a copy would otherwise keep going out in a format some mail apps
 * do not show. For the brand kit page: whoever opens it may change the library.
 */
import { api } from '@owlat/api';

export function useBrandLogoCopies() {
	const { data: logos } = useOrganizationQuery(api.workspaces.brandKit.logosWithoutEmailCopy);
	const { addEmailCopies } = useEmailImageCopy();

	// Only what the page was opened with: the picker converts a logo chosen here,
	// and says so when it cannot.
	let isDone = false;
	watch(
		logos,
		(pending) => {
			if (!pending || isDone) return;
			isDone = true;
			void addEmailCopies(pending.map((picture) => ({ picture })));
		},
		{ immediate: true }
	);
}
