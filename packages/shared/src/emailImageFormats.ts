/**
 * Which picture formats mail apps show.
 *
 * PNG, JPEG and GIF show everywhere. Anything else is missing somewhere, and
 * the recipient sees an empty box, so a picture in another format gets a PNG or
 * JPEG copy for emails (`mediaAssets.emailCopy`) or a warning before the send.
 *
 * `missingIn` holds what the bundled Can I Email data says;
 * `__tests__/emailImageFormats.test.ts` compares the two, so a data refresh that
 * changes the picture fails there. The names are product names, which no
 * language translates.
 */

export interface EmailImageFormat {
	/** What people call it. */
	name: string;
	/** The mail apps that do not show it. Empty when it is most of them. */
	missingIn: readonly string[];
}

interface ListedFormat extends EmailImageFormat {
	types: readonly [string, ...string[]];
	extensions: readonly [string, ...string[]];
}

/** The picture formats that do not show in every mail app. */
const EMAIL_IMAGE_FORMATS: readonly ListedFormat[] = [
	{
		name: 'SVG',
		types: ['image/svg+xml'],
		extensions: ['svg'],
		missingIn: ['Outlook 2016 (Windows)', 'Mail.ru'],
	},
	{
		name: 'WebP',
		types: ['image/webp'],
		extensions: ['webp'],
		missingIn: ['Outlook (Windows)'],
	},
	{
		name: 'AVIF',
		types: ['image/avif'],
		extensions: ['avif'],
		missingIn: [
			'Outlook (Windows)',
			'GMX',
			'WEB.DE',
			'IONOS',
			'Orange',
			'SFR',
			'Fastmail',
			'Mail.ru',
		],
	},
	{
		name: 'BMP',
		types: ['image/bmp', 'image/x-ms-bmp'],
		extensions: ['bmp'],
		missingIn: ['GMX', 'WEB.DE'],
	},
	{
		name: 'ICO',
		types: ['image/x-icon', 'image/vnd.microsoft.icon'],
		extensions: ['ico'],
		missingIn: ['Outlook (Windows)', 'SFR'],
	},
	{
		name: 'HEIC',
		types: ['image/heic', 'image/heif'],
		extensions: ['heic', 'heif'],
		missingIn: [],
	},
	{ name: 'TIFF', types: ['image/tiff'], extensions: ['tiff', 'tif'], missingIn: [] },
];

const SAFE_TYPES: ReadonlySet<string> = new Set([
	'image/png',
	'image/jpeg',
	'image/jpg',
	'image/gif',
	// Other names for JPEG and PNG, and a PNG whose first frame shows everywhere.
	'image/pjpeg',
	'image/x-png',
	'image/apng',
]);

const SAFE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
	['png', 'image/png'],
	['jpg', 'image/jpeg'],
	['jpeg', 'image/jpeg'],
	['gif', 'image/gif'],
]);

/**
 * The format behind a content type when not every mail app shows it, or `null`
 * when all of them do or the type is no picture at all.
 */
export function unsafeEmailImageFormat(contentType: string): EmailImageFormat | null {
	const type = contentType.split(';')[0]!.trim().toLowerCase();
	if (!type.startsWith('image/') || SAFE_TYPES.has(type)) return null;
	const listed = EMAIL_IMAGE_FORMATS.find((format) => format.types.includes(type));
	return listed
		? { name: listed.name, missingIn: listed.missingIn }
		: { name: type.slice('image/'.length).toUpperCase(), missingIn: [] };
}

/**
 * The content type a picture address names by its file extension, or `null`.
 * Files in the media library have addresses without one.
 */
export function emailImageTypeFromUrl(url: string): string | null {
	let path: string;
	try {
		path = new URL(url).pathname;
	} catch {
		return null;
	}
	const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
	if (!extension) return null;
	return (
		SAFE_EXTENSIONS.get(extension) ??
		EMAIL_IMAGE_FORMATS.find((format) => format.extensions.includes(extension))?.types[0] ??
		null
	);
}
