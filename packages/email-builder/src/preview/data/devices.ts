import type { DevicePreset } from '../types';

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
