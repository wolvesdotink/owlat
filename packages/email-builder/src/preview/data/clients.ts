import {
	emailClientFamilies,
	emailClients as sharedClients,
	emailOpenShares,
	type EmailClientFamily,
	type EmailPlatform,
} from '@owlat/shared/compatibility';
import type { EmailClient, EmailClientGroup } from '../types';

const PLATFORM_ICONS: Record<EmailPlatform, string> = {
	'desktop-webmail': 'globe',
	'desktop-app': 'monitor',
	windows: 'monitor',
	macos: 'monitor',
	ios: 'smartphone',
	android: 'smartphone',
};

export const emailClients: EmailClient[] = sharedClients.map((client) => ({
	...client,
	icon: PLATFORM_ICONS[client.platform],
}));

/**
 * The clients by family. The shares are counted per product, not per app, so a
 * family gets the sum of its figures and a single client gets none.
 */
export const emailClientGroups: EmailClientGroup[] = (
	Object.keys(emailClientFamilies) as EmailClientFamily[]
).map((family) => {
	const clients = emailClients.filter((client) => client.family === family);
	const shares = new Set(clients.flatMap((client) => client.opens ?? []));
	return {
		family,
		name: emailClientFamilies[family],
		icon: clients[0]!.icon,
		clients,
		openShare: [...shares].reduce((sum, share) => sum + emailOpenShares[share], 0),
	};
});

/**
 * Popular clients for quick selection
 */
export const popularClients = [
	'apple-mail-ios',
	'gmail-webmail',
	'outlook-windows',
	'outlook-webmail',
	'yahoo-webmail',
];
