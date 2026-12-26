/**
 * The mail clients Owlat knows. This is the only list of them: the builder's
 * client picker, the simulators of `@owlat/email-renderer`, the columns of the
 * Block modules' compatibility data and the health score all read it.
 */

import type { ClientSupport, SupportLevel } from './types';

import { emailOpenShares, type EmailOpenShare } from './openShares';

/** The families in the order the picker lists them. Keys are Can I Email's. */
export const emailClientFamilies = {
	'apple-mail': 'Apple Mail',
	gmail: 'Gmail',
	outlook: 'Outlook',
	yahoo: 'Yahoo Mail',
	'samsung-email': 'Samsung Email',
	protonmail: 'ProtonMail',
	thunderbird: 'Thunderbird',
	gmx: 'GMX',
	'web-de': 'WEB.DE',
	orange: 'Orange',
	laposte: 'La Poste',
	hey: 'HEY',
	fastmail: 'Fastmail',
} as const;

export type EmailClientFamily = keyof typeof emailClientFamilies;

export type EmailPlatform =
	| 'desktop-webmail'
	| 'desktop-app'
	| 'ios'
	| 'android'
	| 'windows'
	| 'macos';

interface ClientEntry {
	id: string;
	family: EmailClientFamily;
	platform: EmailPlatform;
	name: string;
	/** What draws the email. Left out for webmail: there it is the reader's browser. */
	engine?: string;
	/** What an author should know about the client, in English; the builder translates it. */
	quirks?: readonly string[];
	/** Its figure in `emailOpenShares`. */
	opens?: EmailOpenShare;
	/** The simulator that shows an email the way it does. */
	simulator: string;
	/** Its column in a Block module's `support` records. */
	support?: string;
	/** Its [family, platform] results in the Can I Email data, the best tested first. */
	canIEmail: ReadonlyArray<readonly [family: string, platform: string]>;
}

// Can I Email has tested too little in T-Online and in the La Poste apps to list
// them: a preview would show guesses.
const clients = [
	{
		id: 'apple-mail-macos',
		family: 'apple-mail',
		platform: 'macos',
		name: 'Apple Mail (macOS)',
		engine: 'WebKit',
		opens: 'apple',
		simulator: 'appleMail',
		support: 'appleMail',
		canIEmail: [['apple-mail', 'macos']],
	},
	{
		id: 'apple-mail-ios',
		family: 'apple-mail',
		platform: 'ios',
		name: 'Apple Mail (iOS)',
		engine: 'WebKit',
		opens: 'apple',
		simulator: 'appleMail',
		support: 'iosMail',
		canIEmail: [['apple-mail', 'ios']],
	},
	{
		id: 'gmail-webmail',
		family: 'gmail',
		platform: 'desktop-webmail',
		name: 'Gmail (Web)',
		quirks: ['No dark mode of its own', 'No CSS animations'],
		opens: 'gmail',
		simulator: 'gmail',
		support: 'gmail',
		canIEmail: [['gmail', 'desktop-webmail']],
	},
	{
		id: 'gmail-ios',
		family: 'gmail',
		platform: 'ios',
		name: 'Gmail (iOS)',
		engine: 'WebKit',
		opens: 'gmail',
		simulator: 'gmail',
		support: 'gmailApp',
		canIEmail: [['gmail', 'ios']],
	},
	{
		id: 'gmail-android',
		family: 'gmail',
		platform: 'android',
		name: 'Gmail (Android)',
		engine: 'Android WebView',
		opens: 'gmail',
		simulator: 'gmail',
		support: 'gmailApp',
		canIEmail: [['gmail', 'android']],
	},
	{
		// No `support` column: Can I Email tests the app with Google accounts. The
		// compatibility score therefore leaves this client out, though it is the
		// weakest behind the Gmail share.
		id: 'gmail-other-account',
		family: 'gmail',
		platform: 'android',
		name: 'Gmail app (other account)',
		engine: 'Android WebView',
		quirks: ['Ignores style blocks'],
		opens: 'gmail',
		simulator: 'gmailOtherAccount',
		canIEmail: [
			['gmail', 'android'],
			['gmail', 'ios'],
		],
	},
	{
		id: 'outlook-windows',
		family: 'outlook',
		platform: 'windows',
		name: 'Outlook (Windows)',
		engine: 'Microsoft Word',
		quirks: ['Uses Word rendering', 'Limited CSS support', 'No flexbox/grid'],
		opens: 'outlook',
		simulator: 'outlookDesktop',
		support: 'outlookDesktop',
		canIEmail: [['outlook', 'windows']],
	},
	{
		// The web app in a window of its own, so it shares Outlook.com's results.
		id: 'outlook-windows-new',
		family: 'outlook',
		platform: 'windows',
		name: 'New Outlook (Windows)',
		engine: 'Edge WebView2',
		simulator: 'outlookNew',
		support: 'outlookNew',
		canIEmail: [['outlook', 'outlook-com']],
	},
	{
		id: 'outlook-macos',
		family: 'outlook',
		platform: 'macos',
		name: 'Outlook (macOS)',
		engine: 'WebKit',
		opens: 'outlook',
		simulator: 'outlookNew',
		support: 'outlookMac',
		canIEmail: [['outlook', 'macos']],
	},
	{
		id: 'outlook-webmail',
		family: 'outlook',
		platform: 'desktop-webmail',
		name: 'Outlook.com',
		opens: 'outlookCom',
		simulator: 'outlookNew',
		support: 'outlook365',
		canIEmail: [['outlook', 'outlook-com']],
	},
	{
		id: 'outlook-ios',
		family: 'outlook',
		platform: 'ios',
		name: 'Outlook (iOS)',
		engine: 'WebKit',
		simulator: 'outlookNew',
		canIEmail: [['outlook', 'ios']],
	},
	{
		id: 'outlook-android',
		family: 'outlook',
		platform: 'android',
		name: 'Outlook (Android)',
		engine: 'Android WebView',
		simulator: 'outlookNew',
		canIEmail: [['outlook', 'android']],
	},
	{
		id: 'yahoo-webmail',
		family: 'yahoo',
		platform: 'desktop-webmail',
		name: 'Yahoo Mail (Web)',
		opens: 'yahoo',
		simulator: 'yahooMail',
		support: 'yahooMail',
		canIEmail: [['yahoo', 'desktop-webmail']],
	},
	{
		id: 'yahoo-ios',
		family: 'yahoo',
		platform: 'ios',
		name: 'Yahoo Mail (iOS)',
		engine: 'WebKit',
		opens: 'yahoo',
		simulator: 'yahooMail',
		support: 'yahooMail',
		canIEmail: [['yahoo', 'ios']],
	},
	{
		id: 'yahoo-android',
		family: 'yahoo',
		platform: 'android',
		name: 'Yahoo Mail (Android)',
		engine: 'Android WebView',
		opens: 'yahoo',
		simulator: 'yahooMail',
		support: 'yahooMail',
		canIEmail: [['yahoo', 'android']],
	},
	{
		id: 'samsung-email-android',
		family: 'samsung-email',
		platform: 'android',
		name: 'Samsung Email',
		engine: 'Android WebView',
		opens: 'samsung',
		simulator: 'samsungMail',
		support: 'samsungMail',
		canIEmail: [['samsung-email', 'android']],
	},
	{
		id: 'protonmail-webmail',
		family: 'protonmail',
		platform: 'desktop-webmail',
		name: 'ProtonMail (Web)',
		simulator: 'protonMail',
		support: 'protonMail',
		canIEmail: [['protonmail', 'desktop-webmail']],
	},
	{
		id: 'protonmail-ios',
		family: 'protonmail',
		platform: 'ios',
		name: 'ProtonMail (iOS)',
		engine: 'WebKit',
		simulator: 'protonMail',
		support: 'protonMail',
		canIEmail: [['protonmail', 'ios']],
	},
	{
		id: 'protonmail-android',
		family: 'protonmail',
		platform: 'android',
		name: 'ProtonMail (Android)',
		engine: 'Android WebView',
		simulator: 'protonMail',
		support: 'protonMail',
		canIEmail: [['protonmail', 'android']],
	},
	{
		id: 'thunderbird-desktop',
		family: 'thunderbird',
		platform: 'desktop-app',
		name: 'Thunderbird',
		engine: 'Gecko',
		quirks: ['Remote content blocked by default'],
		opens: 'thunderbird',
		simulator: 'thunderbird',
		support: 'thunderbird',
		canIEmail: [
			['thunderbird', 'macos'],
			['thunderbird', 'windows'],
		],
	},
	{
		id: 'gmx-webmail',
		family: 'gmx',
		platform: 'desktop-webmail',
		name: 'GMX (Web)',
		quirks: ['Ignores style blocks'],
		simulator: 'gmxWeb',
		canIEmail: [['gmx', 'desktop-webmail']],
	},
	{
		id: 'gmx-ios',
		family: 'gmx',
		platform: 'ios',
		name: 'GMX (iOS)',
		engine: 'WebKit',
		simulator: 'gmxIos',
		canIEmail: [['gmx', 'ios']],
	},
	{
		id: 'gmx-android',
		family: 'gmx',
		platform: 'android',
		name: 'GMX (Android)',
		engine: 'Android WebView',
		simulator: 'gmxAndroid',
		canIEmail: [['gmx', 'android']],
	},
	{
		id: 'web-de-webmail',
		family: 'web-de',
		platform: 'desktop-webmail',
		name: 'WEB.DE (Web)',
		quirks: ['Ignores style blocks'],
		simulator: 'gmxWeb',
		canIEmail: [['web-de', 'desktop-webmail']],
	},
	{
		id: 'web-de-ios',
		family: 'web-de',
		platform: 'ios',
		name: 'WEB.DE (iOS)',
		engine: 'WebKit',
		simulator: 'gmxIos',
		canIEmail: [['web-de', 'ios']],
	},
	{
		id: 'web-de-android',
		family: 'web-de',
		platform: 'android',
		name: 'WEB.DE (Android)',
		engine: 'Android WebView',
		simulator: 'gmxAndroid',
		canIEmail: [['web-de', 'android']],
	},
	{
		id: 'orange-webmail',
		family: 'orange',
		platform: 'desktop-webmail',
		name: 'Orange (Web)',
		opens: 'orange',
		simulator: 'orange',
		canIEmail: [['orange', 'desktop-webmail']],
	},
	{
		id: 'orange-ios',
		family: 'orange',
		platform: 'ios',
		name: 'Orange (iOS)',
		engine: 'WebKit',
		opens: 'orange',
		simulator: 'orange',
		canIEmail: [['orange', 'ios']],
	},
	{
		id: 'orange-android',
		family: 'orange',
		platform: 'android',
		name: 'Orange (Android)',
		engine: 'Android WebView',
		opens: 'orange',
		simulator: 'orange',
		canIEmail: [['orange', 'android']],
	},
	{
		id: 'laposte-webmail',
		family: 'laposte',
		platform: 'desktop-webmail',
		name: 'La Poste (Web)',
		quirks: ['Ignores style blocks'],
		simulator: 'laPoste',
		canIEmail: [['laposte', 'desktop-webmail']],
	},
	{
		id: 'hey-webmail',
		family: 'hey',
		platform: 'desktop-webmail',
		name: 'HEY',
		simulator: 'hey',
		canIEmail: [['hey', 'desktop-webmail']],
	},
	{
		id: 'fastmail-webmail',
		family: 'fastmail',
		platform: 'desktop-webmail',
		name: 'Fastmail',
		simulator: 'fastmail',
		canIEmail: [['fastmail', 'desktop-webmail']],
	},
] as const satisfies readonly ClientEntry[];

type Client = (typeof clients)[number];

/** The simulators the clients use; `@owlat/email-renderer` has one for each. */
export type EmailClientSimulator = Client['simulator'];

/** The columns of a `ClientSupport` record. */
export type EmailClientColumn = Extract<Client, { support: string }>['support'];

export interface EmailClientInfo extends ClientEntry {
	simulator: EmailClientSimulator;
	support?: EmailClientColumn;
}

export const emailClients: readonly EmailClientInfo[] = clients;

/** Every column of a `ClientSupport` record, once. */
export const emailClientColumns: readonly EmailClientColumn[] = [
	...new Set(emailClients.flatMap((client) => client.support ?? [])),
];

/** The names of the clients a column stands for. */
export const emailClientColumnName = (column: EmailClientColumn): string =>
	emailClients
		.filter((client) => client.support === column)
		.map((client) => client.name)
		.join(', ');

/** The columns behind each open share that has any. */
export const emailOpenShareColumns = (Object.keys(emailOpenShares) as EmailOpenShare[])
	.map((share) => ({
		percent: emailOpenShares[share],
		columns: emailClientColumns.filter((column) =>
			emailClients.some((client) => client.opens === share && client.support === column)
		),
	}))
	.filter(({ columns }) => columns.length > 0);

/**
 * Reusable "supported in every client" baseline. Block modules spread this
 * when most clients support a feature and only a few diverge —
 * `{ ...fullSupport, outlookDesktop: 'none' }`.
 */
export const fullSupport = Object.fromEntries(
	emailClientColumns.map((column): [EmailClientColumn, SupportLevel] => [column, 'full'])
) as ClientSupport;
