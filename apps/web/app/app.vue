<script setup lang="ts">
import { defineComponent } from 'vue';
import { pendingArrivalUndos } from '~/lib/pendingArrivalUndos';

// Skip auth-dependent identity tracking on public pages (share, archive, etc.)
// to avoid unnecessary session/token requests for unauthenticated visitors. It
// starts on the first app route instead — at boot, or when a visit that began
// on a public page moves into the app — and is mounted as a component so its
// watchers get the setup context they need.
const identityTracking = useLeftPublicPages();
const PostHogIdentity = defineComponent({
	name: 'PostHogIdentity',
	setup() {
		usePostHogIdentity();
		return () => null;
	},
});

/**
 * `<html lang>` follows the active locale.
 *
 * `nuxt.config`'s `app.head.htmlAttrs.lang` is deliberately unset — a value
 * there is baked into every page and would leave a German reader on a document
 * that still claims `lang="en"`, which is what a screen reader picks its voice
 * and its pronunciation rules from (WCAG 3.1.1). `useLocaleHead()` writes the
 * locale's BCP 47 tag (`de-DE`, not `de`) instead, and it is bound through a
 * `useHead` getter rather than spread once so the attribute is re-evaluated
 * when the language picker switches locales instead of freezing at first
 * render.
 *
 * Only `htmlAttrs` is taken: with `strategy: 'no_prefix'` every locale shares
 * one URL, so the `hreflang` alternates `useLocaleHead()` can also emit would
 * all point at the same page.
 */
const localeHead = useLocaleHead();

// A guard let this navigation finish without knowing whether the visitor is
// signed in (utils/sessionHold.ts): neither the layout nor the page may be set
// up. Read from the router itself, not `useRoute()`, which follows a new route
// only once its page has rendered, and here none does.
const router = useRouter();
const awaitingSession = computed(() => router.currentRoute.value.meta.awaitingSession === true);
/** The hosts below ask for the organization and load chunks: not on a held route. */
const appHosts = computed(() => identityTracking.value && !awaitingSession.value);

// Read-on-arrival undos still finishing on the server outlive the toast or
// page that started them; their host lives here, only while one is pending.
// It is lazy: the host subscribes to the queue as it finds it when it mounts,
// so an undo that finished while its chunk loaded is still announced.
const hasPendingArrivalUndo = computed(() => pendingArrivalUndos.value.length > 0);

useHead(() => ({ htmlAttrs: localeHead.value.htmlAttrs }));
</script>

<template>
	<div>
		<!-- Route-progress indicator: a slow, Convex-backed page keeps its old
		     content on screen (page transition mode: out-in) while this brand bar
		     signals the navigation is in flight — so a delayed route never reads
		     as a frozen or blank pane. Throttled so instant navigations don't
		     flash it. -->
		<NuxtLoadingIndicator color="var(--color-brand)" :height="2" />

		<PostHogIdentity v-if="appHosts" />

		<!-- Not lazy: a chunk could not load from a server that is down. -->
		<ShellSessionHold v-if="awaitingSession" />
		<NuxtLayout v-else>
			<AppPageOutlet />
		</NuxtLayout>

		<!-- Global toast notifications (client-only to avoid SSR hydration mismatch) -->
		<ClientOnly>
			<UiToast />
			<!-- Slow-save notice, its Details dialog and the connection
			     announcements; app pages only, like identity tracking. Lazy, so
			     the entry bundle every page boots with stays out of it. -->
			<LazyShellBackendStatusHost v-if="appHosts" />
			<LazyPostboxArrivalUndoHost v-if="hasPendingArrivalUndo" />
			<!-- "Owlat was updated" for a tab older than the server's build; app
			     pages only. Lazy for the same reason as the status host. -->
			<LazySystemAppUpdatedBanner v-if="appHosts" />
			<!-- The one dialog behind useConfirm(). Not lazy: a question asked
			     before a lazy chunk arrived would find no host and answer no. -->
			<ShellConfirmDialogHost />
		</ClientOnly>
	</div>
</template>
