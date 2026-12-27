<script setup lang="ts">
/**
 * In place of the page while the server does not say whether the visitor is
 * signed in (see utils/sessionHold.ts). It asks again with a growing delay and
 * repeats the held navigation once there is an answer, so the guards decide on
 * it: on to the page, or to sign-in. A page whose own request got no answer
 * renders it too and passes that request as `repeat`.
 *
 * Going back online or showing the tab again needs no listener here: the
 * better-auth session store asks on both by itself, and `status` follows.
 */
import { CircleWarningIcon } from '@coolicons/vue';
import { nextDelay, type RetryPolicy } from '@owlat/shared/retryPolicy';
import { authClient } from '~/lib/auth-client';
import { isDesktopRuntime } from '~/lib/desktop/activeWorkspace';

const props = defineProps<{
	/** What to do again instead of the held navigation. */
	repeat?: () => Promise<void>;
}>();

// Up to half the delay again on top: tabs that lost the server together do not
// all come back to it in the same instant.
const RETRY: RetryPolicy = {
	baseMs: 2_000,
	capMs: 10_000,
	jitter: { kind: 'upTo', ratio: 0.5 },
};
/** A slow answer still counts for this long before the request is replaced. */
const HUNG_REQUEST_MS = 15_000;

const { t } = useI18n();
const nuxtApp = useNuxtApp();
const router = useRouter();
const { status, recheckSession } = useAuth();
const isDesktop = isDesktopRuntime();

useHead({ title: () => t('shell.sessionHold.pageTitle') });

/** The person pressed the button and no answer has come yet. */
const isTrying = ref(false);
let retries = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** Counts repeats, so one that a newer repeat or the unmount overtook stays out. */
let latestRepeat = 0;

function isUnknown(): boolean {
	return status.value === 'pending' || status.value === 'error';
}

function schedule() {
	clearTimeout(timer);
	const floor = status.value === 'pending' ? HUNG_REQUEST_MS : undefined;
	timer = setTimeout(retry, nextDelay(RETRY, retries, floor));
}

function retry() {
	retries++;
	if (isUnknown()) {
		void recheckSession();
		schedule();
	} else {
		void repeatHeld();
	}
}

async function repeatHeld() {
	const own = ++latestRepeat;
	clearTimeout(timer);
	try {
		if (props.repeat) {
			await props.repeat();
		} else {
			// Convex may have given up on its token during the outage. The signal
			// installs its auth again, before the page opens its first query. It
			// also turns `status` pending and back, which starts another repeat, so
			// it is not for a `repeat` that can fail while the session is known.
			if (status.value === 'authenticated') authClient.$store.notify('$sessionSignal');
			const { path, query, hash } = router.currentRoute.value;
			await router.replace({ path, query, hash, force: true });
		}
	} catch {
		// Reported by the router's own error hooks; still held, so tried again.
	}
	if (own !== latestRepeat) return;
	if (props.repeat || router.currentRoute.value.meta.awaitingSession) stayHeld();
}

/** The repeat ended here. No page renders, so nothing else ends its progress bar. */
function stayHeld() {
	isTrying.value = false;
	void nuxtApp.callHook('page:loading:end');
	schedule();
}

function tryNow() {
	isTrying.value = true;
	retries = 0;
	retry();
}

watch(
	status,
	() => {
		if (!isUnknown()) return void repeatHeld();
		if (status.value === 'error') isTrying.value = false;
		schedule();
	},
	// A request that fails at once passes through `pending` within one tick.
	{ flush: 'sync' }
);
onMounted(stayHeld);
onBeforeUnmount(() => {
	latestRepeat++;
	clearTimeout(timer);
});
</script>

<template>
	<main class="flex min-h-dvh flex-col items-center justify-center bg-bg-base">
		<!-- The window controls and the workspace switcher; desktop chunks are local files. -->
		<LazyDesktopTitlebar v-if="isDesktop" />
		<UiEmptyState
			role="alert"
			:icon="CircleWarningIcon"
			:title="t('shell.sessionHold.title')"
			:description="t('shell.sessionHold.description')"
		>
			<template #action>
				<UiButton :aria-busy="isTrying" @click="tryNow">
					{{ isTrying ? t('shell.sessionHold.trying') : t('common.tryAgain') }}
				</UiButton>
			</template>
		</UiEmptyState>
	</main>
</template>
