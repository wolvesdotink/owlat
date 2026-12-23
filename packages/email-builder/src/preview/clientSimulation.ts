import {
	simulateEmailClient,
	type ClientSimulation,
} from '@owlat/email-renderer/client-simulation';
import type { TargetClient } from '@owlat/email-renderer';
import type { EmailClient } from './types';

export type SimulationResult = ClientSimulation;

/** The renderer's simulator for each family of the client list. */
const SIMULATOR_BY_FAMILY: Partial<Record<EmailClient['family'], TargetClient>> = {
	gmail: 'gmail',
	outlook: 'outlookNew',
	'apple-mail': 'appleMail',
	yahoo: 'yahooMail',
	'samsung-email': 'samsungMail',
	protonmail: 'protonMail',
	thunderbird: 'thunderbird',
	hey: 'hey',
	fastmail: 'fastmail',
};

/** Clients that show an email differently from the rest of their family. */
const SIMULATOR_BY_CLIENT: Record<string, TargetClient> = {
	'gmail-other-account': 'gmailOtherAccount',
	'outlook-windows': 'outlookDesktop',
};

/**
 * The email as sent, the way `client` shows it with its light or dark mode on.
 * Pass the email without the preview's own dark mode: that one forces the dark
 * colours on clients that ignore them.
 */
export function applyClientSimulation(
	html: string,
	client: EmailClient,
	darkMode = false
): SimulationResult {
	const simulator = SIMULATOR_BY_CLIENT[client.id] ?? SIMULATOR_BY_FAMILY[client.family];
	if (!simulator) return withoutSimulation(html);
	return simulateEmailClient(html, simulator, { colorScheme: darkMode ? 'dark' : 'light' });
}

export const withoutSimulation = (html: string): SimulationResult => ({
	html,
	removedCssDeclarations: 0,
	removedElements: 0,
	strippedAttributes: 0,
	blockedImages: 0,
	droppedStyles: [],
});
