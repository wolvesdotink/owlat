/**
 * "Pause all AI clients": stops every connection of the member at once. The AI
 * clients page and the command palette share it, so the way to stop a client
 * that misbehaves works from every page.
 */
import { api } from '@owlat/api';
import type { ConvexClient } from 'convex/browser';

interface PauseMcpClientsDeps {
	client: ConvexClient | null;
	t: (key: string, named?: Record<string, unknown>, plural?: number) => string;
	showToast: (message: string, type: 'success' | 'error' | 'info') => unknown;
}

/** Pause them all and say how many were running. */
export async function pauseMcpClients({ client, t, showToast }: PauseMcpClientsDeps) {
	try {
		if (!client) throw new Error('No backend connection');
		const { paused } = await client.mutation(api.mcp.clients.pauseAll, {});
		if (paused === 0) showToast(t('shared.pauseMcpClients.noneRunning'), 'info');
		else showToast(t('shared.pauseMcpClients.paused', { count: paused }, paused), 'success');
	} catch {
		showToast(t('shared.pauseMcpClients.failed'), 'error');
	}
}
