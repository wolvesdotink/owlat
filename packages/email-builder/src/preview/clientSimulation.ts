import {
	simulateEmailClient,
	type ClientSimulation,
} from '@owlat/email-renderer/client-simulation';
import type { EmailClient } from './types';

export type SimulationResult = ClientSimulation;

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
	return simulateEmailClient(html, client.simulator, { colorScheme: darkMode ? 'dark' : 'light' });
}

export const withoutSimulation = (html: string): SimulationResult => ({
	html,
	removedCssDeclarations: 0,
	removedElements: 0,
	strippedAttributes: 0,
	blockedImages: 0,
	droppedStyles: [],
});
