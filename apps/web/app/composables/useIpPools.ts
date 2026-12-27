import { api } from '@owlat/api';
import type { OutboundIpPool, OutboundIpPools } from '@owlat/shared/outboundIpPools';
import { useServerSettings } from '~/composables/useServerSettings';
import {
	isSamePools,
	poolEnvValues,
	poolProblems,
	poolRows,
	poolsFromRows,
	prunePoolDraft,
	withPoolDraft,
	type PoolDraft,
} from '~/utils/ipPools';

const SETTLE_INTERVAL_MS = 5_000;
/** Two minutes: the mail server stops, starts and checks its addresses in one. */
const SETTLE_ATTEMPTS = 24;

/**
 * `waiting`: saved, and the mail server is restarting. `late`: it has not
 * reported the saved pools in time. `manual`: it needs a restart by hand.
 */
export type IpPoolSettling = 'waiting' | 'late' | 'manual';

/**
 * The sending pools as the mail server reports them, the edits on top, and the
 * way from "saved" to "the mail server runs with it".
 */
export function useIpPools() {
	const { t } = useI18n();
	const overview = useOrganizationQuery(api.analytics.reputationQueries.getSendingOverview);
	const settings = useServerSettings();
	const refresh = useBackendOperation(api.delivery.ipPools.refresh, {
		label: () => t('components.delivery.ipPools.refreshOperation'),
		type: 'action',
		announce: false,
	});

	const warming = computed(() => overview.data.value?.warming ?? null);
	const reported = computed<OutboundIpPools | null>(() => warming.value?.pools ?? null);

	const saved = shallowRef<OutboundIpPools | null>(null);
	const settling = ref<IpPoolSettling | null>(null);
	/** What an edit is measured against: the saved pools until they are reported. */
	const current = computed(() => saved.value ?? reported.value);

	const draft = shallowRef<PoolDraft>({});
	const rows = computed(() => (current.value ? poolRows(current.value, draft.value) : []));
	const pools = computed(() => poolsFromRows(rows.value));
	const changes = computed(() => rows.value.filter((row) => row.change !== 'none'));
	const problems = computed(() => (changes.value.length > 0 ? poolProblems(pools.value) : []));

	// An edit the mail server already runs with is done, and must not come back as
	// a change when the pools move on.
	watch(current, (now) => {
		if (now) draft.value = prunePoolDraft(now, draft.value);
	});

	function setPools(ip: string, wanted: readonly OutboundIpPool[]) {
		if (current.value) draft.value = withPoolDraft(current.value, draft.value, ip, wanted);
	}

	function reset(ip?: string) {
		if (ip === undefined) draft.value = {};
		else {
			const { [ip]: _reset, ...rest } = draft.value;
			draft.value = rest;
		}
	}

	// ── From saved to running ────────────────────────────────────────────────
	let timer: ReturnType<typeof setTimeout> | undefined;
	let isGone = false;
	/** Counts the waits, so a read that outlives its own does not go on asking. */
	let round = 0;
	/** Pools the mail server may still report on its way to the saved ones. */
	let passing: OutboundIpPools[] = [];

	function stopAsking() {
		clearTimeout(timer);
		round += 1;
	}

	function finish() {
		stopAsking();
		passing = [];
		saved.value = null;
		settling.value = null;
		settings.notice.value = null;
	}

	function settle(attemptsLeft: number) {
		if (attemptsLeft === 0) {
			settling.value = 'late';
			return;
		}
		settling.value = 'waiting';
		const mine = round;
		timer = setTimeout(async () => {
			// A failed read is expected while the mail server restarts.
			await refresh.run({ recheckIdentity: false }, { onError: () => true });
			if (mine === round) settle(attemptsLeft - 1);
		}, SETTLE_INTERVAL_MS);
	}

	watch(reported, (now) => {
		// Pools that are neither the saved ones nor on the way there were saved by
		// someone else, and theirs are what the mail server runs with.
		if (now && saved.value && !passing.some((pools) => isSamePools(pools, now))) finish();
	});

	onScopeDispose(() => {
		isGone = true;
		stopAsking();
	});

	async function apply(): Promise<boolean> {
		const target = pools.value;
		if (changes.value.length === 0 || problems.value.length > 0) return false;
		if (!(await settings.save(poolEnvValues(target)))) return false;
		if (isGone) return true;
		stopAsking();
		draft.value = {};
		if (reported.value && isSamePools(reported.value, target)) {
			finish();
			return true;
		}
		for (const earlier of [reported.value, saved.value]) if (earlier) passing.push(earlier);
		passing = passing.filter((pools) => !isSamePools(pools, target));
		saved.value = target;
		if (settings.notice.value?.kind === 'saved') settle(SETTLE_ATTEMPTS);
		else settling.value = 'manual';
		return true;
	}

	return {
		overview,
		warming,
		reported,
		current,
		rows,
		pools,
		changes,
		problems,
		settling: readonly(settling),
		setPools,
		reset,
		apply,
		isSaving: settings.isSaving,
		notice: settings.notice,
		/** Read the mail server's state now; `recheckIdentity` repeats its DNS checks. */
		refresh: (recheckIdentity: boolean) =>
			refresh.run({ recheckIdentity }, recheckIdentity ? {} : { onError: () => true }),
		isRefreshing: refresh.isLoading,
	};
}
