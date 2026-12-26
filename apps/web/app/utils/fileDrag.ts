/** The type browsers list for a drag that carries files from the OS. */
const FILES_TYPE = 'Files';

/**
 * True when a drag carries files from outside the page. Text, links and the
 * thread list's own row drags carry no `Files` type and are left alone.
 */
export function isFileDrag(dataTransfer: DataTransfer | null | undefined): boolean {
	if (!dataTransfer) return false;
	return Array.from(dataTransfer.types ?? []).includes(FILES_TYPE);
}
