import { emailOpenSharesSource } from '@owlat/shared/compatibility';

/** A share of email opens as the locale writes a percentage. */
export const formatOpenShare = (percent: number, locale: string): string =>
	(percent / 100).toLocaleString(locale, { style: 'percent', maximumFractionDigits: 2 });

/** Who counted the opens and in which month, as message parameters. */
export const openSharesSource = (locale: string): { source: string; month: string } => ({
	source: emailOpenSharesSource.name,
	month: new Date(`${emailOpenSharesSource.month}-01T00:00:00Z`).toLocaleDateString(locale, {
		month: 'long',
		year: 'numeric',
		timeZone: 'UTC',
	}),
});
