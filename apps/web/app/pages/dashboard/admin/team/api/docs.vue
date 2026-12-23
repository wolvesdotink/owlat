<script setup lang="ts">
/**
 * Instance-specific API quickstart. The full endpoint reference lives on the
 * docs site — this page used to hand-maintain a 565-line copy of that
 * catalog (with a placeholder base URL), which drifted from the real API.
 * Now it only shows what the docs site cannot: THIS instance's base URL and
 * ready-to-paste snippets against it.
 */
import { BookOpenIcon, CheckIcon, CopyIcon, ExternalLinkIcon } from '@coolicons/vue';
import { API_QUICKSTART_ROUTES } from '~/lib/apiQuickstartRoutes';

const { t } = useI18n();

useHead({ title: () => t('dashboard.admin.team.api.docs.pageTitle') });

definePageMeta({
	layout: 'admin',
	middleware: ['auth', 'admin'],
});

const runtimeConfig = useRuntimeConfig();
const apiBaseUrl = computed(
	() => runtimeConfig.public.convexSiteUrl || runtimeConfig.public.convexUrl || ''
);

/** The MCP server over the same operations; it takes the same API keys. */
const mcpUrl = computed(() =>
	apiBaseUrl.value ? `${apiBaseUrl.value.replace(/\/+$/, '')}/mcp/workspace` : ''
);

const { copy, copiedKey } = useCopyToClipboard();

const curlExample = computed(() =>
	[
		`curl -X POST ${apiBaseUrl.value}/api/v1/contacts \\`,
		"  -H 'Authorization: Bearer YOUR_API_KEY' \\",
		"  -H 'Content-Type: application/json' \\",
		`  -d '{"email": "jane@example.com", "firstName": "Jane"}'`,
	].join('\n')
);

const endpoints = computed(() =>
	API_QUICKSTART_ROUTES.map((route) => ({
		method: route.methods.join('/'),
		path: route.path,
		description: t(`dashboard.admin.team.api.docs.endpoints.${route.key}`),
	}))
);
</script>

<template>
	<div>
		<UiPageHeader class="mb-8" :title="t('dashboard.admin.team.api.docs.title')">
			<template #description>
				<I18nT keypath="dashboard.admin.team.api.docs.intro" tag="span" scope="global">
					<template #settingsLink>
						<NuxtLink to="/dashboard/admin/team/api" class="link">{{
							t('dashboard.admin.team.api.docs.introLink')
						}}</NuxtLink>
					</template>
				</I18nT>
			</template>
		</UiPageHeader>

		<UiCard class="mb-6">
			<h2 class="text-base font-medium text-text-secondary mb-2">
				{{ t('dashboard.admin.team.api.docs.baseUrlTitle') }}
			</h2>
			<div class="flex items-center gap-2">
				<code
					class="flex-1 px-3 py-2 bg-bg-surface border border-border-subtle rounded-lg text-sm text-text-primary overflow-x-auto"
				>
					{{ apiBaseUrl || t('dashboard.admin.team.api.docs.baseUrlMissing') }}
				</code>
				<UiTooltip v-if="apiBaseUrl" :text="t('dashboard.admin.team.api.docs.copyBaseUrl')">
					<UiButton
						variant="secondary"
						size="sm"
						:aria-label="t('dashboard.admin.team.api.docs.copyBaseUrl')"
						@click="copy(apiBaseUrl, 'base-url')"
					>
						<component
							:is="copiedKey === 'base-url' ? CheckIcon : CopyIcon"
							class="w-4 h-4"
							aria-hidden="true"
						/>
					</UiButton>
				</UiTooltip>
			</div>
		</UiCard>

		<UiCard class="mb-6">
			<div class="flex items-center justify-between mb-2">
				<h2 class="text-base font-medium text-text-secondary">
					{{ t('dashboard.admin.team.api.docs.createContact') }}
				</h2>
				<UiTooltip :text="t('dashboard.admin.team.api.docs.copyRequest')">
					<UiButton
						variant="ghost"
						size="sm"
						:aria-label="t('dashboard.admin.team.api.docs.copyRequest')"
						@click="copy(curlExample, 'curl')"
					>
						<component
							:is="copiedKey === 'curl' ? CheckIcon : CopyIcon"
							class="w-4 h-4"
							aria-hidden="true"
						/>
					</UiButton>
				</UiTooltip>
			</div>
			<pre
				class="px-3 py-2 bg-bg-surface border border-border-subtle rounded-lg text-xs text-text-primary overflow-x-auto"
			><code>{{ curlExample }}</code></pre>
		</UiCard>

		<UiCard v-if="mcpUrl" class="mb-6">
			<h2 class="text-base font-medium text-text-secondary mb-2">
				{{ t('dashboard.admin.team.api.docs.mcpTitle') }}
			</h2>
			<p class="text-sm text-text-secondary mb-3">
				{{ t('dashboard.admin.team.api.docs.mcpDescription') }}
			</p>
			<div class="flex items-center gap-2">
				<code
					class="flex-1 px-3 py-2 bg-bg-surface border border-border-subtle rounded-lg text-sm text-text-primary overflow-x-auto"
				>
					{{ mcpUrl }}
				</code>
				<UiTooltip :text="t('dashboard.admin.team.api.docs.copyMcpUrl')">
					<UiButton
						variant="secondary"
						size="sm"
						:aria-label="t('dashboard.admin.team.api.docs.copyMcpUrl')"
						@click="copy(mcpUrl, 'mcp-url')"
					>
						<component
							:is="copiedKey === 'mcp-url' ? CheckIcon : CopyIcon"
							class="w-4 h-4"
							aria-hidden="true"
						/>
					</UiButton>
				</UiTooltip>
			</div>
		</UiCard>

		<!-- The copy buttons swap their icon only; this tells a screen reader. -->
		<p class="sr-only" role="status" aria-live="polite">
			{{ copiedKey ? t('common.copied') : '' }}
		</p>

		<UiCard class="mb-6" padding="none" overflow="hidden">
			<!-- The method and path cells do not wrap, so on a phone the table
			     scrolls inside the card instead of being cut off by it. -->
			<div class="overflow-x-auto">
				<table class="w-full text-sm">
					<thead>
						<tr class="border-b border-border-subtle text-left">
							<th class="px-4 py-3 text-xs font-medium text-text-secondary">
								{{ t('dashboard.admin.team.api.docs.table.method') }}
							</th>
							<th class="px-4 py-3 text-xs font-medium text-text-secondary">
								{{ t('dashboard.admin.team.api.docs.table.endpoint') }}
							</th>
							<th class="px-4 py-3 text-xs font-medium text-text-secondary">
								{{ t('common.description') }}
							</th>
						</tr>
					</thead>
					<tbody>
						<tr
							v-for="e in endpoints"
							:key="e.path"
							class="border-b border-border-subtle last:border-0"
						>
							<td class="px-4 py-3 font-mono text-xs text-text-tertiary whitespace-nowrap">
								{{ e.method }}
							</td>
							<td class="px-4 py-3 font-mono text-xs text-text-primary whitespace-nowrap">
								{{ e.path }}
							</td>
							<td class="px-4 py-3 text-text-secondary">{{ e.description }}</td>
						</tr>
					</tbody>
				</table>
			</div>
		</UiCard>

		<UiButton
			href="https://docs.owlat.app/api/"
			target="_blank"
			rel="noopener noreferrer"
			class="gap-2"
		>
			<BookOpenIcon class="w-4 h-4" />
			{{ t('dashboard.admin.team.api.docs.fullReference') }}
			<ExternalLinkIcon class="w-3.5 h-3.5" />
		</UiButton>
	</div>
</template>
