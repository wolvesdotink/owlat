/**
 * What the previewer adds to the mail clients of `@owlat/shared/compatibility`.
 */

import type { EmailClientFamily, EmailClientInfo } from '@owlat/shared/compatibility';

export interface EmailClient extends EmailClientInfo {
	icon: string;
}

export interface EmailClientGroup {
	family: EmailClientFamily;
	name: string;
	icon: string;
	clients: EmailClient[];
	/** Percent of email opens in the whole family; 0 without a published figure. */
	openShare: number;
}

export interface DevicePreset {
	id: string;
	name: string;
	icon: string;
	width: number;
	height: number;
	type: 'desktop' | 'tablet' | 'mobile';
	scale?: number;
}
