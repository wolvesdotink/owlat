/**
 * The DNS suffixes Microsoft receives mail under: `<tenant>.mail.protection.outlook.com`
 * and, for a Microsoft 365 domain with DNSSEC, `<tenant>.<subdomain>.mx.microsoft`.
 * Some older tenants still publish `<tenant>.mail.eo.outlook.com`.
 * Consumer domains use `*.olc.protection.outlook.com`.
 *
 * Shared because MTA routing, the sending-domain setup and Microsoft sign-in
 * all have to recognise the same hosts.
 */
export const MICROSOFT_MX_SUFFIXES = [
	'protection.outlook.com',
	'mail.eo.outlook.com',
	'mx.microsoft',
] as const;

/** Whether an MX exchange is Microsoft's. Matched on DNS label boundaries. */
export function isMicrosoftMxHost(exchange: string): boolean {
	const host = exchange.trim().toLowerCase().replace(/\.$/, '');
	return MICROSOFT_MX_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}
