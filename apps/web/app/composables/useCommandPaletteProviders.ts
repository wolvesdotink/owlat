import { api } from '@owlat/api';
import type { PaletteItem } from '~/lib/commandPalette';
import type { NavigationPaletteItem, SettingsPaletteItem } from '~/lib/commandPaletteCore';
import { routePaletteTargets } from '~/lib/commandPaletteRoutes';
import { quickCreateEntriesFor, type QuickCreateId } from '~/lib/quickCreate';
import { parseKeywords, SETTINGS_REGISTRY, settingsControlTargets } from '~/lib/settingsRegistry';
import { adminControlTargets } from '~/lib/adminSettingsControls';
import { useAdminEnvironment } from '~/composables/useAdminEnvironment';
import { useZenMode } from '~/composables/useZenMode';
import { useGettingStartedControls } from '~/composables/useGettingStartedControls';
import { usePostboxSignInCode } from '~/composables/postbox/usePostboxSignInCode';
import { checkForMail } from '~/lib/postboxCheckForMail';
import { pauseMcpClients } from '~/lib/pauseMcpClients';
import {
	CloudDownloadIcon,
	ExpandIcon,
	InboxIcon,
	KeyIcon,
	ListChecklistIcon,
	LogInIcon,
	PaperPlaneIcon,
	PauseIcon,
	ReloadIcon,
	ShrinkIcon,
	SparklesIcon,
} from '@coolicons/vue';

/**
 * Static item providers for the app-wide command palette (AppCommandPalette):
 *   - verbs — what creates something: New campaign, Compose, New contact;
 *   - actions — the verbs that create nothing: Copy latest sign-in code,
 *     Check for mail, Pause all AI clients, Ask knowledge, Zen, the setup checklist, updates;
 *   - sidebar-context switch — offers the OTHER context (Conversations ↔ Sending),
 *     only while the sidebar toggle itself exists (both contexts survived the
 *     feature flags); runs the same last-visited navigation as the toggle;
 *   - navigation — every sidebar destination (shared useDashboardNavigation),
 *     plus every other labelled route in the breadcrumb table (the admin leaves
 *     the sidebar hides behind a hub), deduped by href and gated the same way;
 *   - settings controls — the individual switches from the settings registry,
 *     each deep-linked to the section that holds it, searchable by synonym,
 *     plus the Workspace controls (DKIM, AI key, …) for owners and admins.
 *
 * The verbs CREATE: "Compose" opens a composer and "New contact" opens the Add
 * dialog, both through the shared `useQuickCreate` entry point — they used to
 * navigate to the matching list and leave the user to find the button.
 *
 * WHICH create verbs exist, and who may run them, is not decided here: the
 * palette projects `lib/quickCreate.ts`, the same registry the header split
 * button and the mobile create sheet read. That table is the reason the palette
 * no longer offers an editor "New contact" — the Add dialog it deep-links to is
 * `canManageContacts` (admin), so the verb was a dead keystroke for everyone
 * else — and the reason a new verb reaches all three surfaces at once. Only the
 * WORDING is the palette's own: a split button under a "Create" label says
 * "Contact", a flat command list has to say "New contact".
 *
 * The query-driven providers (object search, recent searches, surface groups)
 * stay in the component — they are entangled with its input state.
 */

/**
 * Palette row id and copy per registry verb. The ids are stable and shared with
 * the contextual surface providers (`lib/commandPaletteSurfaces.ts` re-emits
 * `verb:new-campaign` only where this provider does not), so they are spelled
 * out rather than derived from the registry id.
 */
const QUICK_CREATE_VERBS: Record<QuickCreateId, { id: string; labelKey: string }> = {
	compose: { id: 'verb:compose', labelKey: 'shared.useCommandPaletteProviders.compose' },
	campaign: { id: 'verb:new-campaign', labelKey: 'shared.useCommandPaletteProviders.newCampaign' },
	aiCampaign: {
		id: 'verb:draft-campaign-ai',
		labelKey: 'shared.useCommandPaletteProviders.draftCampaignWithAi',
	},
	contact: { id: 'verb:new-contact', labelKey: 'shared.useCommandPaletteProviders.newContact' },
	automation: {
		id: 'verb:new-automation',
		labelKey: 'shared.useCommandPaletteProviders.newAutomation',
	},
	transactional: {
		id: 'verb:new-transactional',
		labelKey: 'shared.useCommandPaletteProviders.newTransactional',
	},
};
export function useCommandPaletteProviders() {
	const { t } = useI18n();
	const { isEnabled: isFeatureEnabled } = useFeatureFlag();
	const { isDesktop } = useDesktopContext();
	const { navigationSections } = useDashboardNavigation();
	const { role } = usePermissions();
	const { openCompose, openNewContact } = useQuickCreate();
	const { showToggle: hasSidebarContexts, activeContext, switchContext } = useSidebarContext();
	const { isZen, toggleZen } = useZenMode();
	const { showChecklist } = useGettingStartedControls();
	// The admin registry's own gates, for the Administration pages the route
	// provider offers. Subscribed only for someone who can open those pages.
	const canAdminister = computed(() => role.value === 'admin' || role.value === 'owner');
	const { environment: adminEnvironment } = useAdminEnvironment(canAdminister);
	// The newest live sign-in code or link in the caller's mailboxes, while the
	// palette is mounted, on an instance with personal mail (the query's floor).
	const hasPersonalMail = computed(
		() => isFeatureEnabled('postbox') || isFeatureEnabled('mail.external')
	);
	const { data: latestSignInCode } = useConvexQuery(api.mail.signInCodes.latestSignInCode, () =>
		hasPersonalMail.value ? {} : 'skip'
	);
	const { copyOrOpen } = usePostboxSignInCode();
	const convex = useConvex();
	const { showToast } = useToast();

	const verbItems = computed<PaletteItem[]>(() => {
		const environment = {
			isFeatureEnabled,
			isDesktop: isDesktop.value,
			role: role.value,
		};
		// The create verbs, in registry order and behind the registry's gates. The
		// two that are overlays rather than pages carry no `href`.
		const verbs: PaletteItem[] = quickCreateEntriesFor(environment).map((entry) => {
			const verb = QUICK_CREATE_VERBS[entry.id];
			const href = entry.href;
			return {
				id: verb.id,
				label: t(verb.labelKey),
				icon: entry.icon,
				...(entry.shortcutId ? { shortcutId: entry.shortcutId } : {}),
				// A verb that is a page is the same result as that page under Go to.
				...(href ? { href } : {}),
				run: href
					? () => void navigateTo(href)
					: entry.id === 'compose'
						? () => void openCompose()
						: () => void openNewContact(),
			};
		});
		return verbs;
	});

	const actionItems = computed<PaletteItem[]>(() => {
		const actions: PaletteItem[] = [];
		const signInCode = latestSignInCode.value;
		if (signInCode) {
			// The subtitle names the sender's domain, as the chip does, so a
			// look-alike domain stands out before the code is used.
			actions.push({
				id: 'verb:copy-sign-in-code',
				label: t(
					signInCode.kind === 'code'
						? 'shared.useCommandPaletteProviders.copySignInCode'
						: 'shared.useCommandPaletteProviders.openSignInLink'
				),
				subtitle:
					signInCode.kind === 'code'
						? `${signInCode.value} · ${signInCode.senderDomain}`
						: signInCode.senderDomain,
				icon: signInCode.kind === 'code' ? KeyIcon : LogInIcon,
				run: () => void copyOrOpen(signInCode),
			});
		}
		// The desktop tray's "Check for Mail", for every client with personal mail.
		if (hasPersonalMail.value) {
			actions.push({
				id: 'verb:check-mail',
				label: t('shared.useCommandPaletteProviders.checkForMail'),
				subtitle: t('shared.useCommandPaletteProviders.checkForMailSubtitle'),
				icon: ReloadIcon,
				run: () => void checkForMail({ client: convex, t, showToast }),
			});
		}
		// Reachable from every page, for the moment a client does something unwanted.
		if (hasPersonalMail.value && isFeatureEnabled('mail.mcp')) {
			actions.push({
				id: 'verb:pause-ai-clients',
				label: t('shared.useCommandPaletteProviders.pauseAiClients'),
				subtitle: t('shared.useCommandPaletteProviders.pauseAiClientsSubtitle'),
				icon: PauseIcon,
				run: () => void pauseMcpClients({ client: convex, t, showToast }),
			});
		}
		if (isFeatureEnabled('ai.knowledge')) {
			actions.push({
				id: 'verb:ask-knowledge',
				label: t('shared.useCommandPaletteProviders.askKnowledge'),
				subtitle: t('shared.useCommandPaletteProviders.askKnowledgeSubtitle'),
				icon: SparklesIcon,
				run: () => window.dispatchEvent(new Event('owlat:open-knowledge-query')),
			});
		}
		actions.push({
			id: 'verb:zen',
			label: isZen.value ? t('components.shell.zen.exit') : t('components.shell.zen.enter'),
			subtitle: t('components.shell.zen.paletteSubtitle'),
			icon: isZen.value ? ShrinkIcon : ExpandIcon,
			run: toggleZen,
		});
		// The way back to Getting started after it was dismissed or finished.
		actions.push({
			id: 'verb:show-setup-checklist',
			label: t('components.dashboard.gettingStarted.show'),
			subtitle: t('components.dashboard.gettingStarted.title'),
			icon: ListChecklistIcon,
			run: () => void showChecklist(),
		});
		if (isDesktop.value) {
			actions.push({
				id: 'verb:check-updates',
				label: t('shared.useCommandPaletteProviders.checkUpdates'),
				icon: CloudDownloadIcon,
				run: () => window.dispatchEvent(new Event('owlat:check-updates')),
			});
		}
		return actions;
	});

	const contextItems = computed<PaletteItem[]>(() => {
		if (!hasSidebarContexts.value) return [];
		const other = activeContext.value === 'inbox' ? ('marketing' as const) : ('inbox' as const);
		return [
			{
				id: `context:${other}`,
				label:
					other === 'inbox'
						? t('shared.useCommandPaletteProviders.switchToInbox')
						: t('shared.useCommandPaletteProviders.switchToSending'),
				subtitle: t('shared.useCommandPaletteProviders.sidebarContext'),
				icon: other === 'inbox' ? InboxIcon : PaperPlaneIcon,
				run: () => void switchContext(other),
			},
		];
	});

	// Section/item names come from the navigation registry, so they are message
	// keys resolved here rather than literal copy.
	// A settings page also answers to its registry synonyms ("preferences" finds
	// the hub, which is titled "General").
	const sidebarItems = computed<NavigationPaletteItem[]>(() =>
		navigationSections.value.flatMap((section) =>
			section.items.map((item) => {
				const settingsEntry = SETTINGS_REGISTRY.find((entry) => entry.path === item.href);
				return {
					id: `nav:${item.href}`,
					label: t(item.name),
					subtitle: t(section.name),
					icon: item.icon,
					href: item.href,
					...(settingsEntry ? { keywords: parseKeywords(t(settingsEntry.keywordsKey)) } : {}),
					run: () => void navigateTo(item.href),
				};
			})
		)
	);

	// Everything the sidebar does NOT list but the IA still labels: the admin
	// leaves behind their hubs (AI provider, webhooks, ramp controls, …) were
	// unreachable by keyboard entirely. Same gates as the sidebar, so a member is
	// never offered an admin page; deduped by route, so the sidebar's own wording
	// and icon win wherever the two tables overlap.
	const routeItems = computed<PaletteItem[]>(() => {
		const known = new Set(navigationSections.value.flatMap((s) => s.items.map((i) => i.href)));
		const environment = {
			isFeatureEnabled,
			isDesktop: isDesktop.value,
			role: role.value,
		};
		return routePaletteTargets(environment, known, adminEnvironment.value).map((target) => ({
			id: `nav:${target.href}`,
			label: t(target.labelKey),
			...(target.contextKey ? { subtitle: t(target.contextKey) } : {}),
			icon: target.icon,
			href: target.href,
			run: () => void navigateTo(target.href),
		}));
	});

	const navItems = computed<NavigationPaletteItem[]>(() => [
		...sidebarItems.value,
		...routeItems.value,
	]);

	// Controls, not destinations: "dark mode" should find Appearance even though
	// no page is called that. The registry declares the synonyms as message keys,
	// so they are resolved — and re-resolved on a locale switch — right here.
	// Workspace controls (DKIM, AI key, webhook secret, …) answer to the role
	// first: a member gets none, whatever the deployment has, and their pages'
	// own registry gates apply on top.
	const settingsItems = computed<SettingsPaletteItem[]>(() =>
		[
			...settingsControlTargets({ isFeatureEnabled, isDesktop: isDesktop.value, role: role.value }),
			...adminControlTargets(adminEnvironment.value, canAdminister.value),
		].map((target) => ({
			id: `setting:${target.id}`,
			label: t(target.control.titleKey),
			subtitle: t(target.entry.titleKey),
			icon: target.entry.icon,
			keywords: parseKeywords(t(target.control.keywordsKey)),
			run: () => void navigateTo(target.href),
		}))
	);

	return { verbItems, actionItems, contextItems, navItems, settingsItems };
}
