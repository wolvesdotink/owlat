<script setup lang="ts">
/**
 * "This device" — everything that is stored on this machine rather than on the
 * server, in the Preferences tree with everything else.
 *
 * This was `/desktop/settings`: a 441-line page outside `/dashboard` with its
 * own chrome, `layout: false`, its own titlebar and its own back link, reachable
 * only from the native menu — and it duplicated the appearance and notification
 * controls that already lived in Preferences. Now it is a normal Preferences
 * page, the theme picker is gone (there is one, on General → Appearance), and
 * `/desktop/settings` is a redirect.
 *
 * Every section self-hides (the pattern `PostboxOfflineSettings` already used):
 * a browser sees push notifications, the marketing notification switches and
 * the offline cache, the desktop app sees the lot, and the page itself is gated
 * out of the registry when none applies. The marketing switches belong to the
 * account, not the device: they decide what push and the desktop notify about,
 * so they sit with the notification settings, and the card (like the page
 * intro) says that they apply on every device. The section
 * `id`s are the settings registry's control anchors, so a palette deep link
 * ("notify me about", "launch at login") lands on the right card.
 */
import { WORKSPACE_ACCENT_OPTIONS } from '~/lib/desktop/workspaceTypes';
import {
	defaultDesktopSettings,
	defaultWorkspaceLocalSettings,
	type GlobalDesktopSettings,
} from '~/lib/desktop/settingsTypes';
import type { RemovalOwner } from '~/composables/useDesktopWorkspaces';
import SettingsResetToDefault from '~/components/settings/ResetToDefault.vue';

const { t } = useI18n();

useHead({ title: () => t('desktop.settings.pageTitle') });

definePageMeta({
	layout: 'preferences',
	middleware: 'auth',
});

const { isEnabled } = useFeatureFlag();
const { isDesktop, platform } = useDesktopContext();
const hasMail = computed(() => isEnabled('postbox') || isEnabled('mail.external'));
const { isAdmin } = usePermissions();
// A sending feature is on, or this admin hears deliverability alerts: notices can fire.
const hasMarketing = computed(
	() => isAdmin.value || (['campaigns', 'automations', 'transactional'] as const).some(isEnabled)
);

const { settings, isReady, setGlobal, workspaceLocal, setWorkspaceLocal } = useDesktopAppSettings();
const { autostartEnabled, isReady: autostartReady, setAutostart } = useDesktopSettings();
const {
	workspaces,
	activeId,
	switchTo,
	removeWorkspace,
	abandonRemoval,
	createRemovalOwner,
	setWorkspaceAccent,
} = useDesktopWorkspaces();

// "Changed from default" markers for the device-local settings, against the
// same defaults a missing settings file is read as. Hidden until the store has
// loaded: before that every value is only the default.
const DESKTOP_DEFAULTS = defaultDesktopSettings().global;
const WORKSPACE_LOCAL_DEFAULTS = defaultWorkspaceLocalSettings();

function isGlobalChanged(key: keyof GlobalDesktopSettings): boolean {
	return isReady.value && settings.value.global[key] !== DESKTOP_DEFAULTS[key];
}

function resetGlobal<K extends keyof GlobalDesktopSettings>(key: K) {
	setGlobal(key, DESKTOP_DEFAULTS[key]);
}

function isMuteChanged(workspaceId: string): boolean {
	return (
		isReady.value &&
		workspaceLocal(workspaceId).muteNotifications !== WORKSPACE_LOCAL_DEFAULTS.muteNotifications
	);
}

function onStartupWorkspaceChange(event: Event) {
	const value = (event.target as HTMLSelectElement).value;
	setGlobal('startupWorkspaceId', value || null);
}

/** Server-side settings live in the dashboard — switch there (reloads the
 * webview when the target isn't the active workspace). */
function openWorkspaceSettings(id: string) {
	if (id === activeId.value) {
		void navigateTo('/dashboard/admin');
		return;
	}
	void switchTo(id, { destination: '/dashboard/admin' });
}

const workspaceToRemove = ref<{ id: string; label: string } | null>(null);
const isRemoving = ref(false);
// The last attempt rejected part-way: the dialog stays open, says so, and offers
// the removal again.
const removeFailed = ref(false);

function askRemoveWorkspace(ws: { id: string; label: string }) {
	removeFailed.value = false;
	workspaceToRemove.value = { id: ws.id, label: ws.label };
}

// This page instance owns the removals it starts: while it is mounted, a
// failed one waits here for Retry or Cancel. Unmounting releases the owner, and
// the composable then settles that removal's failure, whether it already
// rejected or does so later. A later instance of this page gets its own owner
// and has no say over a removal this one started.
let removalOwner: RemovalOwner | null = null;
onMounted(() => {
	removalOwner = createRemovalOwner();
});
onBeforeUnmount(() => {
	removalOwner?.release();
	removalOwner = null;
});

/**
 * Every way out of the failed dialog (Cancel, close, Esc, backdrop) goes
 * through here. A removal that got part-way may have left the page out of step
 * with what is stored; `abandonRemoval` then reloads to re-seed it, and the
 * dialog waits for that in its loading state.
 */
function settleFailedRemoval(): boolean {
	if (!removeFailed.value) return false;
	removeFailed.value = false;
	const reload = abandonRemoval(removalOwner ?? undefined);
	if (!reload) return false;
	isRemoving.value = true;
	void reload.then(() => {
		// Still here: the reload was refused (an unsaved-changes prompt) or
		// stalled. Offer Retry and Cancel again instead of waiting for it.
		isRemoving.value = false;
		removeFailed.value = true;
	});
	return true;
}

function onRemoveDialogOpen(open: boolean) {
	if (open) return;
	if (settleFailedRemoval()) return;
	workspaceToRemove.value = null;
}

async function confirmRemoveWorkspace() {
	const target = workspaceToRemove.value;
	if (!target || isRemoving.value) return;
	isRemoving.value = true;
	removeFailed.value = false;
	try {
		// Navigates away (webview reload) on completion, so the dialog stays in
		// its loading state on success: there is nothing to clean up, and a
		// second confirm cannot start another removal.
		await removeWorkspace(target.id, removalOwner ?? undefined);
	} catch (e) {
		// A step can reject after earlier ones landed (signed out, session
		// discarded, maybe already off the list). Every step is safe to repeat,
		// so Retry runs the whole removal again; Cancel settles the page instead.
		console.warn('[desktop] removing the workspace failed:', e);
		removeFailed.value = true;
		isRemoving.value = false;
	}
}
</script>

<template>
	<div>
		<p class="mb-6 text-text-secondary">
			{{ t('dashboard.preferences.device.intro') }}
		</p>

		<!-- Web Push: this browser or installed web app. Hides itself on the
		     desktop app and while the server has no VAPID keys. -->
		<PreferencesWebPush v-if="!isDesktop" />

		<!-- Campaign, automation and sending notifications: the person's own
		     switches, on the server, so they hold for push and the desktop alike.
		     Hides itself when none can fire for this person. -->
		<PreferencesMarketingNotifications v-if="!isDesktop && hasMarketing" />

		<!-- The opt-in alert chimes: account switches, like the marketing ones.
		     Hides itself when no alert it covers can reach this person. -->
		<PostboxAlertSoundSettings v-if="!isDesktop" />

		<!-- Offline read cache: device-local, never synced. Any browser. -->
		<div v-if="hasMail" id="offline" class="scroll-mt-6">
			<PostboxOfflineSettings />
		</div>

		<!-- Email links: this browser's mailto handler. The desktop app is the
		     operating system's handler instead (the default-app card below). -->
		<PreferencesMailtoHandler v-if="!isDesktop && hasMail" />

		<template v-if="isDesktop">
			<section id="notifications" class="card !p-0 mb-6 scroll-mt-6 overflow-hidden">
				<header class="px-5 py-3 border-b border-border-subtle">
					<h2 class="text-base font-medium">{{ t('desktop.settings.notifications.title') }}</h2>
				</header>
				<!-- Rows are a <div> with a <label for>, not a wrapping <label>: the
				     Reset button would otherwise become the label's control. -->
				<div class="flex items-center justify-between gap-4 px-5 py-4">
					<span>
						<span class="flex items-center gap-2">
							<label for="desktop-notifications-enabled" class="block text-sm font-medium">{{
								t('desktop.settings.notifications.title')
							}}</label>
							<SettingsResetToDefault
								:changed="isGlobalChanged('notificationsEnabled')"
								:label="t('desktop.settings.notifications.title')"
								:disabled="!isReady"
								@reset="resetGlobal('notificationsEnabled')"
							/>
						</span>
						<span class="block text-xs text-text-tertiary">{{
							t('desktop.settings.notifications.description')
						}}</span>
					</span>
					<UiSwitch
						id="desktop-notifications-enabled"
						:model-value="settings.global.notificationsEnabled"
						:disabled="!isReady"
						@update:model-value="setGlobal('notificationsEnabled', $event)"
					/>
				</div>
				<div
					class="flex items-center justify-between gap-4 border-t border-border-subtle px-5 py-4"
				>
					<span>
						<span class="flex items-center gap-2">
							<label for="desktop-unread-badge" class="block text-sm font-medium">{{
								t('desktop.settings.unreadBadge.title')
							}}</label>
							<SettingsResetToDefault
								:changed="isGlobalChanged('showUnreadBadge')"
								:label="t('desktop.settings.unreadBadge.title')"
								:disabled="!isReady"
								@reset="resetGlobal('showUnreadBadge')"
							/>
						</span>
						<span class="block text-xs text-text-tertiary">{{
							t('desktop.settings.unreadBadge.description')
						}}</span>
					</span>
					<UiSwitch
						id="desktop-unread-badge"
						:model-value="settings.global.showUnreadBadge"
						:disabled="!isReady"
						@update:model-value="setGlobal('showUnreadBadge', $event)"
					/>
				</div>
			</section>

			<!-- Which mail is worth a notification, quiet hours, preview hiding. -->
			<PostboxNotificationSettings v-if="hasMail" />

			<PostboxAlertSoundSettings />

			<PreferencesMarketingNotifications v-if="hasMarketing" />

			<section id="startup" class="card !p-0 mb-6 scroll-mt-6 overflow-hidden">
				<header class="px-5 py-3 border-b border-border-subtle">
					<h2 class="text-base font-medium">{{ t('desktop.settings.globalHeading') }}</h2>
				</header>
				<label class="flex items-center justify-between gap-4 px-5 py-4">
					<span>
						<span class="block text-sm font-medium">{{
							t('desktop.settings.autostart.title')
						}}</span>
						<span class="block text-xs text-text-tertiary">{{
							t('desktop.settings.autostart.description')
						}}</span>
					</span>
					<UiSwitch
						:model-value="autostartEnabled"
						:disabled="!autostartReady"
						@update:model-value="setAutostart"
					/>
				</label>
				<div
					class="flex items-center justify-between gap-4 border-t border-border-subtle px-5 py-4"
				>
					<span>
						<span class="flex items-center gap-2">
							<label for="desktop-startup-workspace" class="block text-sm font-medium">{{
								t('desktop.settings.startup.title')
							}}</label>
							<SettingsResetToDefault
								:changed="isGlobalChanged('startupWorkspaceId')"
								:label="t('desktop.settings.startup.title')"
								:disabled="!isReady"
								@reset="resetGlobal('startupWorkspaceId')"
							/>
						</span>
						<span class="block text-xs text-text-tertiary">{{
							t('desktop.settings.startup.description')
						}}</span>
					</span>
					<select
						id="desktop-startup-workspace"
						class="input input-sm max-w-[14rem] shrink-0"
						:value="settings.global.startupWorkspaceId ?? ''"
						:disabled="!isReady || workspaces.length === 0"
						@change="onStartupWorkspaceChange"
					>
						<option value="">{{ t('desktop.settings.startup.lastActive') }}</option>
						<option v-for="ws in workspaces" :key="ws.id" :value="ws.id">{{ ws.label }}</option>
					</select>
				</div>
			</section>

			<DesktopTraySettings />

			<section id="updates" class="card mb-6 scroll-mt-6">
				<DesktopUpdateCard />
			</section>

			<!-- macOS, Windows and Linux all require a user action in the OS
			     settings: there is no reliable API to register the default mail
			     handler programmatically, so we say where to look. -->
			<section id="default-app" class="card mb-6 scroll-mt-6">
				<h2 class="text-sm font-medium">{{ t('desktop.settings.defaultApp.title') }}</h2>
				<I18nT
					keypath="desktop.settings.defaultApp.description"
					tag="p"
					class="mt-1 mb-2 text-xs text-text-tertiary"
					scope="global"
				>
					<template #mailto><code>mailto:</code></template>
				</I18nT>
				<ul class="list-disc space-y-1 pl-5 text-xs text-text-tertiary">
					<I18nT
						v-if="platform === 'mac'"
						keypath="desktop.settings.defaultApp.macos"
						tag="li"
						scope="global"
					>
						<template #path
							><strong>{{ t('desktop.settings.defaultApp.macosPath') }}</strong></template
						>
						<template #setting
							><strong>{{ t('desktop.settings.defaultApp.macosSetting') }}</strong></template
						>
					</I18nT>
					<I18nT
						v-else-if="platform === 'windows'"
						keypath="desktop.settings.defaultApp.windows"
						tag="li"
						scope="global"
					>
						<template #path
							><strong>{{ t('desktop.settings.defaultApp.windowsPath') }}</strong></template
						>
						<template #scheme><code>mailto</code></template>
					</I18nT>
					<I18nT v-else keypath="desktop.settings.defaultApp.linux" tag="li" scope="global">
						<template #handler><code>x-scheme-handler/mailto</code></template>
						<template #command
							><code>xdg-mime default owlat.desktop x-scheme-handler/mailto</code></template
						>
					</I18nT>
				</ul>
			</section>

			<section id="workspaces" class="scroll-mt-6">
				<h2 class="mb-2 text-2xs font-medium uppercase tracking-wider text-text-tertiary">
					{{ t('desktop.settings.workspaces.heading') }}
				</h2>

				<div v-if="workspaces.length === 0" class="card text-center">
					<p class="mb-4 text-sm text-text-secondary">
						{{ t('desktop.settings.workspaces.empty') }}
					</p>
					<UiButton to="/desktop/welcome" size="sm">
						{{ t('desktop.settings.workspaces.connect') }}
					</UiButton>
				</div>

				<ul v-else class="space-y-3">
					<li v-for="ws in workspaces" :key="ws.id" class="card p-4">
						<div class="flex items-start justify-between gap-4">
							<div class="min-w-0">
								<div class="flex items-center gap-2">
									<span
										class="size-2.5 shrink-0 rounded-full"
										:style="{ backgroundColor: ws.accentColor }"
									/>
									<span class="truncate text-sm font-medium" :title="ws.label">{{ ws.label }}</span>
									<UiBadge v-if="ws.id === activeId" variant="success" pill>
										{{ t('common.active') }}
									</UiBadge>
								</div>
								<span class="mt-0.5 block truncate text-xs text-text-secondary">
									{{ ws.siteUrl }}
								</span>
							</div>
							<div class="flex shrink-0 items-center gap-1">
								<UiButton
									variant="ghost"
									size="sm"
									type="button"
									:aria-label="`${t('desktop.settings.workspaces.settings')}: ${ws.label}`"
									@click="openWorkspaceSettings(ws.id)"
								>
									{{ t('desktop.settings.workspaces.settings') }}
								</UiButton>
								<UiButton
									variant="danger-ghost"
									size="sm"
									type="button"
									:aria-label="`${t('common.remove')}: ${ws.label}`"
									@click="askRemoveWorkspace(ws)"
								>
									{{ t('common.remove') }}
								</UiButton>
							</div>
						</div>

						<div
							class="mt-3 flex items-center justify-between border-t border-border-subtle pt-3 pointer-coarse:flex-wrap pointer-coarse:gap-3"
						>
							<!-- Identity accent -->
							<DesktopWorkspaceAccentPicker
								:options="WORKSPACE_ACCENT_OPTIONS"
								:model-value="ws.accentColor"
								@update:model-value="setWorkspaceAccent(ws.id, $event)"
							/>

							<!-- Device-local mute -->
							<div class="flex items-center gap-2 text-xs text-text-secondary">
								<SettingsResetToDefault
									:changed="isMuteChanged(ws.id)"
									:label="
										t('components.settings.resetToDefault.names.workspaceMute', {
											workspace: ws.label,
										})
									"
									:disabled="!isReady"
									@reset="
										setWorkspaceLocal(
											ws.id,
											'muteNotifications',
											WORKSPACE_LOCAL_DEFAULTS.muteNotifications
										)
									"
								/>
								<label :for="`desktop-workspace-mute-${ws.id}`">{{
									t('desktop.settings.workspaces.mute')
								}}</label>
								<UiSwitch
									:id="`desktop-workspace-mute-${ws.id}`"
									:model-value="workspaceLocal(ws.id).muteNotifications"
									:disabled="!isReady"
									@update:model-value="setWorkspaceLocal(ws.id, 'muteNotifications', $event)"
								/>
							</div>
						</div>
					</li>
				</ul>

				<UiConfirmationDialog
					:open="!!workspaceToRemove"
					variant="danger"
					:title="t('desktop.settings.workspaces.removeDialog.title')"
					:description="
						t('desktop.settings.workspaces.removeDialog.description', {
							workspace:
								workspaceToRemove?.label ??
								t('desktop.settings.workspaces.removeDialog.fallbackName'),
						})
					"
					:confirm-text="
						removeFailed
							? t('desktop.settings.workspaces.removeDialog.retry')
							: t('desktop.settings.workspaces.removeDialog.confirm')
					"
					:is-loading="isRemoving"
					@update:open="onRemoveDialogOpen"
					@confirm="confirmRemoveWorkspace"
				>
					<p v-if="removeFailed" role="alert" class="mt-3 text-sm text-error">
						{{ t('desktop.settings.workspaces.removeDialog.failed') }}
					</p>
				</UiConfirmationDialog>
			</section>
		</template>

		<p
			v-else-if="!hasMail && !hasMarketing"
			class="card p-8 text-center text-sm text-text-secondary"
		>
			{{ t('dashboard.preferences.device.nothingHere') }}
		</p>
	</div>
</template>
