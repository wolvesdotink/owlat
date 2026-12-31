/**
 * The member's MCP clients (AI clients reaching their mail over MCP): list,
 * connect, change, pause and revoke, plus the server address a client is
 * pointed at.
 */

import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { getActiveWorkspace, isDesktopRuntime } from '~/lib/desktop/activeWorkspace';
import { pauseMcpClients } from '~/lib/pauseMcpClients';
import { mcpSettingsChanges, type McpClientSettings } from '~/utils/mcpClientPermissions';

export type McpClient = FunctionReturnType<typeof api.mcp.clients.list>[number];

/** Shown instead of a host when the instance has no public site URL configured. */
const SITE_URL_PLACEHOLDER = 'https://<your-convex-site-url>';

export function useMcpClients() {
	const { t } = useI18n();
	const runtimeConfig = useRuntimeConfig();
	const convex = useConvex();
	const { showToast } = useToast();
	const { isEnabled } = useFeatureFlag();
	const { data, isLoading, error, refetch } = useConvexQuery(api.mcp.clients.list, () => ({}));
	const clients = computed(() => data.value ?? []);

	// The MCP route is an HTTP action, served on the Convex SITE origin. The
	// desktop app talks to whichever workspace is active, so it asks that one.
	const serverUrl = computed(() => {
		const siteUrl = isDesktopRuntime()
			? getActiveWorkspace()?.convexSiteUrl
			: runtimeConfig.public.convexSiteUrl;
		const base = (siteUrl || '').replace(/\/+$/, '');
		return `${base || SITE_URL_PLACEHOLDER}/mcp/postbox`;
	});

	const createOperation = useBackendOperation(api.mcp.clients.create, {
		label: () => t('shared.useMcpClients.createOperation'),
	});
	const updateOperation = useBackendOperation(api.mcp.clients.update, {
		label: () => t('shared.useMcpClients.updateOperation'),
	});
	const pauseOperation = useBackendOperation(api.mcp.clients.setPaused, {
		label: () => t('shared.useMcpClients.pauseOperation'),
	});
	const revokeOperation = useBackendOperation(api.mcp.clients.revoke, {
		label: () => t('shared.useMcpClients.revokeOperation'),
	});

	function create({ expiresAt, ...settings }: McpClientSettings) {
		return createOperation.run({ ...settings, ...(expiresAt !== null ? { expiresAt } : {}) });
	}

	function update(client: McpClient, settings: McpClientSettings) {
		return updateOperation.run({
			clientId: client._id,
			...mcpSettingsChanges(client, settings, isEnabled('mail.mcpUnattended')),
		});
	}

	function setPaused(clientId: Id<'mcpClients'>, isPaused: boolean) {
		return pauseOperation.run({ clientId, isPaused });
	}

	function pauseAll() {
		return pauseMcpClients({ client: convex, t, showToast });
	}

	async function revoke(clientId: Id<'mcpClients'>) {
		await revokeOperation.run({ clientId });
	}

	return {
		clients,
		isLoading,
		error,
		refetch,
		serverUrl,
		create,
		update,
		setPaused,
		pauseAll,
		revoke,
	};
}
