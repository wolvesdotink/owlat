<script setup lang="ts">
/**
 * Whether this server can send mail itself, asked while the operator chooses
 * how to send. The result is advice: it never changes or blocks the choice.
 *
 * It runs on a button press, not on mount, because it connects to third
 * parties. The setup token lives here because the endpoint needs it, and the
 * provider check further down the step reads the same value.
 */
import type { SendingPreflight, SendingProblem } from '@owlat/shared/sendingPreflight';
import { apiFetch } from '~/lib/csrfFetch';
import {
	CircleCheckIcon,
	CircleHelpIcon,
	ExternalLinkIcon,
	TriangleWarningIcon,
} from '@coolicons/vue';

const props = defineProps<{
	/** Sending addresses typed so far, comma-separated; the first public one is checked. */
	ips: string;
}>();
const token = defineModel<string>('token', { required: true });

const GUIDE = 'https://docs.owlat.app/guide/sending-from-a-vps';

const { t } = useI18n();

const running = ref(false);
const tokenError = ref('');
const failed = ref(false);
const result = ref<SendingPreflight | null>(null);

type Tone = 'ok' | 'problem' | 'unknown';
const TONES = {
	ok: { icon: CircleCheckIcon, class: 'text-success' },
	problem: { icon: TriangleWarningIcon, class: 'text-warning' },
	unknown: { icon: CircleHelpIcon, class: 'text-text-tertiary' },
} as const;

const HEADLINE_TONE: Record<SendingPreflight['recommendation'], Tone> = {
	direct: 'ok',
	relay: 'problem',
	unknown: 'unknown',
};

const rows = computed(() => {
	const report = result.value;
	if (report === null) return [];
	const { address, port25, reverseDns, ptrNames, blocklists } = report;
	const names = ptrNames.join(', ');
	const listNames = (status: 'clean' | 'listed' | 'unknown') =>
		blocklists.filter((list) => list.status === status).map((list) => list.name);
	const [listed, clean, unknown] = [
		listNames('listed'),
		listNames('clean'),
		listNames('unknown'),
	] as const;
	const couldNotCheck = t('setup.email.sendingCheck.couldNotCheck');

	const port25Row = {
		label: t('setup.email.sendingCheck.port25.label'),
		tone: (port25 === 'open' ? 'ok' : port25 === 'blocked' ? 'problem' : 'unknown') as Tone,
		value:
			port25 === 'open'
				? t('setup.email.sendingCheck.port25.open')
				: port25 === 'blocked'
					? t('setup.email.sendingCheck.port25.blocked')
					: t('setup.email.sendingCheck.port25.unknown'),
	};
	const reverseDnsRow = {
		label: t('setup.email.sendingCheck.reverseDns.label'),
		tone: (reverseDns === 'failed' ? 'problem' : reverseDns) as Tone,
		value:
			reverseDns === 'unknown'
				? couldNotCheck
				: reverseDns === 'ok'
					? t('setup.email.sendingCheck.reverseDns.ok', { address, names })
					: names
						? t('setup.email.sendingCheck.reverseDns.mismatch', { address, names })
						: t('setup.email.sendingCheck.reverseDns.missing', { address }),
	};
	const blocklistParts = [
		...(listed.length > 0
			? [t('setup.email.sendingCheck.blocklists.listed', { lists: listed.join(', ') })]
			: []),
		...(clean.length > 0
			? [t('setup.email.sendingCheck.blocklists.clean', { lists: clean.join(', ') })]
			: []),
		...(unknown.length > 0
			? [t('setup.email.sendingCheck.blocklists.unknown', { lists: unknown.join(', ') })]
			: []),
	];
	const blocklistRow = {
		label: t('setup.email.sendingCheck.blocklists.label'),
		tone: (listed.length > 0
			? 'problem'
			: unknown.length === 0 && clean.length > 0
				? 'ok'
				: 'unknown') as Tone,
		value: blocklistParts.length > 0 ? blocklistParts.join(' ') : couldNotCheck,
	};
	return [port25Row, reverseDnsRow, blocklistRow];
});

function problemText(problem: SendingProblem): string {
	const list = problem.list ?? '';
	switch (problem.id) {
		case 'port25_blocked':
			return t('setup.email.sendingCheck.fixes.port25');
		case 'no_ptr':
			return t('setup.email.sendingCheck.fixes.noPtr');
		case 'fcrdns_mismatch':
			return t('setup.email.sendingCheck.fixes.ptrMismatch');
		case 'no_ipv4':
			return t('setup.email.sendingCheck.fixes.noIpv4');
		case 'spamhaus_pbl':
			return t('setup.email.sendingCheck.fixes.listedByPolicy');
		case 'spamhaus_drop':
			return t('setup.email.sendingCheck.fixes.listedNetwork');
		default:
			return t('setup.email.sendingCheck.fixes.listed', { list });
	}
}

const fixes = computed(() => [...new Set((result.value?.problems ?? []).map(problemText))]);

async function check() {
	if (running.value) return;
	tokenError.value = '';
	failed.value = false;
	const setupToken = token.value.trim();
	if (setupToken === '') {
		tokenError.value = t('setup.email.sendingCheck.missingToken');
		return;
	}
	running.value = true;
	result.value = null;
	try {
		result.value = await apiFetch<SendingPreflight>('/api/setup/sending-check', {
			method: 'POST',
			headers: { 'X-Setup-Token': setupToken },
			body: { ips: props.ips },
			retry: 0,
			// The server bounds every check; this only ends a request that never returns.
			timeout: 30_000,
		});
	} catch (cause) {
		if ((cause as { statusCode?: number }).statusCode === 401) {
			tokenError.value = t('setup.email.sendingCheck.wrongToken');
		} else {
			failed.value = true;
		}
	} finally {
		running.value = false;
	}
}
</script>

<template>
	<UiCard padding="lg" data-testid="sending-check">
		<h2 class="font-medium text-text-primary">{{ t('setup.email.sendingCheck.title') }}</h2>
		<p class="mt-1 text-sm text-text-secondary">{{ t('setup.email.sendingCheck.body') }}</p>
		<p class="mt-2 text-sm text-text-tertiary">{{ t('setup.email.sendingCheck.privacy') }}</p>

		<div class="mt-5">
			<UiInput
				v-model="token"
				type="password"
				:label="t('setup.email.setupTokenLabel')"
				placeholder="stk_…"
				autocomplete="off"
				:help-text="t('setup.email.setupTokenHelp')"
				:error="tokenError || undefined"
				@keydown.enter.prevent="check"
			/>
		</div>
		<UiButton
			class="mt-4"
			variant="secondary"
			:loading="running"
			data-testid="sending-check-run"
			@click="check"
		>
			{{
				running
					? t('setup.email.sendingCheck.running')
					: result
						? t('setup.email.sendingCheck.again')
						: t('setup.email.sendingCheck.run')
			}}
		</UiButton>

		<!-- Always present, so a screen reader announces the result when it arrives. -->
		<div role="status">
			<p v-if="failed" class="mt-4 text-sm text-text-secondary">
				{{ t('setup.email.sendingCheck.failed') }}
			</p>
			<div
				v-if="result"
				class="mt-6 border-t border-border-subtle pt-6"
				data-testid="sending-check-result"
			>
				<h3 class="flex items-start gap-2 font-medium text-text-primary">
					<component
						:is="TONES[HEADLINE_TONE[result.recommendation]].icon"
						class="mt-0.5 h-5 w-5 shrink-0"
						:class="TONES[HEADLINE_TONE[result.recommendation]].class"
						aria-hidden="true"
					/>
					{{
						result.recommendation === 'relay'
							? t('setup.email.sendingCheck.relay.title')
							: result.recommendation === 'direct'
								? t('setup.email.sendingCheck.direct.title')
								: t('setup.email.sendingCheck.unknown.title')
					}}
				</h3>
				<p class="mt-1 text-sm text-text-secondary">
					{{
						result.recommendation === 'relay'
							? t('setup.email.sendingCheck.relay.body')
							: result.recommendation === 'direct'
								? t('setup.email.sendingCheck.direct.body')
								: t('setup.email.sendingCheck.unknown.body')
					}}
				</p>

				<dl class="mt-4 space-y-2 text-sm">
					<div v-for="row in rows" :key="row.label" class="sm:flex sm:gap-3">
						<dt class="shrink-0 text-text-secondary sm:w-40">{{ row.label }}</dt>
						<dd class="flex min-w-0 items-start gap-2 text-text-primary">
							<component
								:is="TONES[row.tone].icon"
								class="mt-0.5 h-4 w-4 shrink-0"
								:class="TONES[row.tone].class"
								aria-hidden="true"
							/>
							<span class="min-w-0 break-words">{{ row.value }}</span>
						</dd>
					</div>
				</dl>
				<p v-if="result.address === null" class="mt-3 text-sm text-text-secondary">
					{{ t('setup.email.sendingCheck.noAddress') }}
				</p>

				<template v-if="fixes.length > 0">
					<h4 class="mt-5 text-sm font-medium text-text-primary">
						{{ t('setup.email.sendingCheck.fixes.title') }}
					</h4>
					<ul class="mt-2 list-disc space-y-1 pl-5 text-sm text-text-secondary">
						<li v-for="fix in fixes" :key="fix">{{ fix }}</li>
					</ul>
				</template>
				<a
					:href="GUIDE"
					target="_blank"
					rel="noopener noreferrer"
					class="mt-4 inline-flex items-center gap-1 text-sm text-brand hover:underline"
				>
					{{ t('common.learnMore') }}
					<ExternalLinkIcon class="h-3 w-3" aria-hidden="true" />
				</a>
			</div>
		</div>
	</UiCard>
</template>
