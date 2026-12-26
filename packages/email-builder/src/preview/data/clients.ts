import {
	emailClientFamilies,
	emailClients as sharedClients,
	emailOpenShares,
	type EmailClientFamily,
	type EmailPlatform,
} from '@owlat/shared/compatibility';
import type { EmailClient, EmailClientGroup, DevicePreset } from '../types';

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
 * Device presets for responsive preview
 */
export const devicePresets: DevicePreset[] = [
	{
		id: 'desktop-large',
		name: 'Desktop (1440px)',
		icon: 'monitor',
		width: 1440,
		height: 900,
		type: 'desktop',
	},
	{
		id: 'desktop',
		name: 'Desktop (1200px)',
		icon: 'monitor',
		width: 1200,
		height: 800,
		type: 'desktop',
	},
	{
		id: 'desktop-small',
		name: 'Desktop (1024px)',
		icon: 'monitor',
		width: 1024,
		height: 768,
		type: 'desktop',
	},
	{
		id: 'tablet-landscape',
		name: 'Tablet Landscape',
		icon: 'tablet',
		width: 1024,
		height: 768,
		type: 'tablet',
	},
	{
		id: 'tablet-portrait',
		name: 'Tablet Portrait',
		icon: 'tablet',
		width: 768,
		height: 1024,
		type: 'tablet',
	},
	{
		id: 'iphone-pro-max',
		name: 'iPhone Pro Max',
		icon: 'smartphone',
		width: 430,
		height: 932,
		type: 'mobile',
	},
	{
		id: 'iphone-pro',
		name: 'iPhone Pro',
		icon: 'smartphone',
		width: 393,
		height: 852,
		type: 'mobile',
	},
	{
		id: 'iphone-se',
		name: 'iPhone SE',
		icon: 'smartphone',
		width: 375,
		height: 667,
		type: 'mobile',
	},
	{
		id: 'android-large',
		name: 'Android Large',
		icon: 'smartphone',
		width: 412,
		height: 915,
		type: 'mobile',
	},
	{
		id: 'android-medium',
		name: 'Android Medium',
		icon: 'smartphone',
		width: 360,
		height: 800,
		type: 'mobile',
	},
];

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
