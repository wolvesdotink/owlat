/**
 * Client render simulators: the registry `renderEmailHtml({ targetClient })`
 * looks clients up in, filled with the built-in ones.
 */

import type { TargetClient } from '../types';
import { clientProfiles } from './profiles';
import { registerClientSimulator } from './registry';
import { simulateEmailClient } from './simulate';

for (const client of Object.keys(clientProfiles) as TargetClient[]) {
	registerClientSimulator(client, (html) => simulateEmailClient(html, client).html);
}

export {
	simulateClient,
	registerClientSimulator,
	unregisterClientSimulator,
	clientSimulators,
} from './registry';
export type { ClientSimulator } from './registry';
