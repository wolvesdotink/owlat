/**
 * Percent of email opens per mail client, from Litmus' Email Client Market
 * Share for October 2026 (1.7 billion opens, read 2026-12-26):
 * https://www.litmus.com/email-client-market-share
 *
 * Litmus publishes one figure for several clients at once, and none for most of
 * the others, so a figure belongs to every client that names it in `opens`.
 * Don't split one up or add one from another report: shares counted in
 * different ways do not compare.
 *
 * `apple` is too high. Apple's Mail Privacy Protection opens emails nobody has
 * read, and some other apps on Apple devices are counted as Apple too. Left out
 * are "Google Android" (0.84), which is no single client, the retired Windows
 * Live Mail (0.01), and Orange.fr (0.01), which has no entry in
 * `clients.ts`.
 */
export const emailOpenShares = {
	apple: 75.84,
	gmail: 17.02,
	/** The desktop apps for Windows and macOS. */
	outlook: 3.49,
	yahoo: 2.25,
	/** Outlook on the web. */
	outlookCom: 0.31,
	thunderbird: 0.13,
	samsung: 0.01,
} as const;

export type EmailOpenShare = keyof typeof emailOpenShares;

/** Where `emailOpenShares` comes from, for the interface to name. */
export const emailOpenSharesSource = { name: 'Litmus', month: '2026-10' } as const;
