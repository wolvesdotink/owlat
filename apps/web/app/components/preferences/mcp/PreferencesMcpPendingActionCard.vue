<script setup lang="ts">
import { api } from '@owlat/api';
import type { McpActionReview, McpPendingAction } from '~/composables/useMcpPendingActions';
import { formatCompactFileSize } from '~/utils/formatters';
import { mcpReviewPreviewSrcdoc } from '~/utils/mcpReviewPreview';

/**
 * `action` is the list's summary; the card loads the full review (every
 * recipient, the whole body as it goes out, the digest approval takes) when
 * it opens. `notice`: why the last approval was refused, shown until the next
 * try.
 */
const props = defineProps<{ action: McpPendingAction; busy: boolean; notice?: string | null }>();

const emit = defineEmits<{ (e: 'approve', reviewDigest: string): void; (e: 'reject'): void }>();

const { t, locale } = useI18n();
const { formatRelativeTime } = useFormat();

const KEY = 'components.preferences.mcpPendingActionCard';

const TITLE_KEYS = {
	mark_threads: `${KEY}.titles.markRead`,
	star_threads: `${KEY}.titles.star`,
	archive_threads: `${KEY}.titles.archive`,
	unarchive_threads: `${KEY}.titles.unarchive`,
	move_threads: `${KEY}.titles.move`,
	label_threads: `${KEY}.titles.label`,
	snooze_threads: `${KEY}.titles.snooze`,
	unsnooze_threads: `${KEY}.titles.unsnooze`,
	pin_threads: `${KEY}.titles.pin`,
	mute_threads: `${KEY}.titles.mute`,
	trash_threads: `${KEY}.titles.trash`,
	restore_threads: `${KEY}.titles.restore`,
	report_spam: `${KEY}.titles.reportSpam`,
	not_spam: `${KEY}.titles.notSpam`,
	create_folder: `${KEY}.titles.createFolder`,
	create_label: `${KEY}.titles.createLabel`,
	create_draft: `${KEY}.titles.createDraft`,
	update_draft: `${KEY}.titles.updateDraft`,
	discard_draft: `${KEY}.titles.discardDraft`,
	send_draft: `${KEY}.titles.sendDraft`,
} as const satisfies Record<McpPendingAction['tool'], string>;

/** The titles of the tools that switch something, when they switch it off. */
const REMOVAL_TITLE_KEYS: Partial<Record<McpPendingAction['tool'], string>> = {
	mark_threads: `${KEY}.titles.markUnread`,
	star_threads: `${KEY}.titles.unstar`,
	label_threads: `${KEY}.titles.unlabel`,
	pin_threads: `${KEY}.titles.unpin`,
	mute_threads: `${KEY}.titles.unmute`,
};

const MESSAGE_TOOLS: ReadonlySet<McpPendingAction['tool']> = new Set([
	'create_draft',
	'update_draft',
	'discard_draft',
	'send_draft',
]);

const {
	data: loaded,
	error: reviewError,
	refetch: refetchReview,
} = useConvexQuery(api.mcp.actions.getReview, () => ({
	actionId: props.action._id,
}));
/** The review of this card's action only, never one still held for another. */
const review = computed(() =>
	loaded.value === null || loaded.value?._id === props.action._id ? loaded.value : undefined
);

const summary = computed(() => props.action.summary);
/**
 * Null until the review loaded; what the card shows of the action from then on.
 * Typed by its declared union: an inferred `??` union drops the send's shape
 * into the all-optional ones, and `in` checks then stop narrowing.
 */
const details = computed<McpActionReview['details'] | null>(() => review.value?.details ?? null);
const title = computed(() => {
	const { tool, clientLabel } = props.action;
	const isRemoval = 'isRemoval' in summary.value && summary.value.isRemoval === true;
	const key = (isRemoval ? REMOVAL_TITLE_KEYS[tool] : undefined) ?? TITLE_KEYS[tool];
	const count = ('threadCount' in summary.value && summary.value.threadCount) || 1;
	return t(key, { client: clientLabel, count }, count);
});

const isMessage = computed(() => MESSAGE_TOOLS.has(props.action.tool));
/** The client asked for a change to a draft that was edited since: only a rejection is left. */
const isDraftChanged = computed(
	() => details.value !== null && 'isDraftChanged' in details.value && details.value.isDraftChanged
);
const isDraftGone = computed(
	() => details.value !== null && 'isDraftGone' in details.value && details.value.isDraftGone
);
const isInaccessible = computed(
	() =>
		('isInaccessible' in summary.value && summary.value.isInaccessible) ||
		(details.value !== null && 'isInaccessible' in details.value && details.value.isInaccessible)
);
const isLoadingReview = computed(
	() => review.value === undefined && !isInaccessible.value && !reviewError.value
);
/**
 * Approval is bound to the digest of the review this card shows; until that
 * loaded, or without one, there is nothing the owner could have reviewed.
 */
const reviewDigest = computed(() => review.value?.reviewDigest ?? null);
const canApprove = computed(
	() =>
		!isDraftGone.value &&
		!isDraftChanged.value &&
		!isInaccessible.value &&
		reviewDigest.value !== null
);
const from = computed(() => (details.value && 'from' in details.value ? details.value.from : null));
const attachments = computed(() =>
	details.value && 'attachments' in details.value ? details.value.attachments : []
);
// Sealing is only a choice where Sealed mail is on; elsewhere every send is ordinary mail.
const sealing = computed(() =>
	details.value &&
	'sealing' in details.value &&
	!(!details.value.sealing.isSealed && details.value.sealing.reason === 'flag_off')
		? details.value.sealing
		: null
);
/** Why a send is not sealed, where the recipients' or the member's keys are the reason. */
const SEAL_REASON_KEYS: Partial<Record<string, string>> = {
	recipient_no_key: `${KEY}.notSealedReasons.recipientNoKey`,
	key_changed: `${KEY}.notSealedReasons.keyChanged`,
	no_signing_key: `${KEY}.notSealedReasons.noSigningKey`,
};
const sealingText = computed(() => {
	if (!sealing.value) return '';
	if (sealing.value.isSealed) return t(`${KEY}.sealed`);
	return t(SEAL_REASON_KEYS[sealing.value.reason] ?? `${KEY}.notSealed`);
});
const newRecipients = computed(() =>
	details.value && 'newRecipients' in details.value ? details.value.newRecipients : []
);
const sendAt = computed(() =>
	details.value && 'sendAt' in details.value ? details.value.sendAt : undefined
);
const until = computed(() =>
	details.value && 'until' in details.value ? details.value.until : undefined
);
const threadSubjects = computed(() =>
	details.value && 'threadSubjects' in details.value ? details.value.threadSubjects : []
);
const summaryLine = computed(() => {
	const value = summary.value;
	if ('isInaccessible' in value) return '';
	return value.subject || value.threadSubject || value.name || '';
});

/**
 * A send previews its HTML part as the recipient sees it, with all of its text
 * beside it and its links below. The preview cannot show what the outgoing
 * stylesheet reveals only in some clients or modes, so the text is never
 * behind a click. A drafted body is text only.
 */
const html = computed(() =>
	details.value && 'html' in details.value && details.value.html ? details.value.html : null
);
const previewSrcdoc = computed(() => (html.value ? mcpReviewPreviewSrcdoc(html.value) : ''));
const hasHiddenContent = computed(
	() =>
		details.value !== null && 'hasHiddenContent' in details.value && details.value.hasHiddenContent
);
const links = computed(() =>
	details.value && 'links' in details.value ? details.value.links : []
);
const LINK_PARTS = ['html', 'text'] as const;
const linkGroups = computed(() =>
	LINK_PARTS.map((part) => ({
		part,
		links: links.value.filter((link) => link.part === part),
	})).filter((group) => group.links.length > 0)
);

function formatTime(ts: number) {
	return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(
		ts
	);
}

const approveLabel = computed(() => {
	if (props.action.tool !== 'send_draft') return t(`${KEY}.approve`);
	return sendAt.value === undefined ? t(`${KEY}.approveSend`) : t(`${KEY}.approveSchedule`);
});

function list(addresses: string[] | undefined) {
	return addresses && addresses.length > 0 ? addresses.join(', ') : '';
}

function approve() {
	if (reviewDigest.value !== null) emit('approve', reviewDigest.value);
}
</script>

<template>
	<article class="rounded-md border border-border-subtle bg-bg-elevated p-4 text-sm">
		<header class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
			<h3 class="font-medium">{{ title }}</h3>
			<span class="text-xs text-text-tertiary">
				{{ t(`${KEY}.asked`, { time: formatRelativeTime(action.createdAt) }) }}
			</span>
		</header>
		<p v-if="action.mailboxAddress" class="text-xs text-text-secondary mt-0.5 break-all">
			{{ action.mailboxAddress }}
		</p>

		<p v-if="isInaccessible" class="mt-3 text-text-secondary">
			{{ t(`${KEY}.inaccessible`) }}
		</p>
		<!-- A failed review read is not a review that is still loading: approval
		     stays off until it loads, so the owner needs a way to ask again. -->
		<div v-else-if="reviewError && review === undefined" class="mt-3" data-test="review-error">
			<p v-if="summaryLine" class="break-words">{{ summaryLine }}</p>
			<UiQueryBoundary :error="reviewError" @retry="refetchReview" />
		</div>
		<div v-else-if="isLoadingReview" class="mt-3 text-text-secondary" data-test="loading">
			<p v-if="summaryLine" class="break-words text-text-primary">{{ summaryLine }}</p>
			<p>{{ t(`${KEY}.loadingReview`) }}</p>
		</div>
		<p v-else-if="!details" class="mt-3 text-text-secondary">{{ t(`${KEY}.reviewGone`) }}</p>
		<p v-else-if="isDraftGone" class="mt-3 text-text-secondary">{{ t(`${KEY}.draftGone`) }}</p>
		<p v-else-if="isDraftChanged" class="mt-3 text-text-secondary" data-test="draft-changed">
			{{ t(`${KEY}.draftChanged`) }}
		</p>
		<dl v-else class="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
			<template v-if="isMessage">
				<template v-if="from">
					<dt class="text-text-tertiary">{{ t(`${KEY}.from`) }}</dt>
					<dd class="break-all">
						{{ from.address }}
						<span v-if="from.isSendAs && from.mailboxName" class="text-text-secondary">
							{{ t(`${KEY}.sendAs`, { name: from.mailboxName }) }}
						</span>
					</dd>
				</template>
				<dt class="text-text-tertiary">{{ t(`${KEY}.to`) }}</dt>
				<dd class="break-all">{{ 'to' in details ? list(details.to) : '' }}</dd>
				<template v-if="'cc' in details && list(details.cc)">
					<dt class="text-text-tertiary">{{ t(`${KEY}.cc`) }}</dt>
					<dd class="break-all">{{ list(details.cc) }}</dd>
				</template>
				<template v-if="'bcc' in details && list(details.bcc)">
					<dt class="text-text-tertiary">{{ t(`${KEY}.bcc`) }}</dt>
					<dd class="break-all">{{ list(details.bcc) }}</dd>
				</template>
				<dt class="text-text-tertiary">{{ t(`${KEY}.subject`) }}</dt>
				<dd class="break-words">
					{{ ('subject' in details && details.subject) || t(`${KEY}.noSubject`) }}
				</dd>
				<template v-if="'inReplyToSubject' in details && details.inReplyToSubject">
					<dt class="text-text-tertiary">{{ t(`${KEY}.inReplyTo`) }}</dt>
					<dd class="break-words">{{ details.inReplyToSubject }}</dd>
				</template>
				<template v-if="sendAt !== undefined">
					<dt class="text-text-tertiary">{{ t(`${KEY}.sendAt`) }}</dt>
					<dd data-test="send-at">{{ formatTime(sendAt) }}</dd>
				</template>
				<template v-if="sealing">
					<dt class="text-text-tertiary">{{ t(`${KEY}.sealing`) }}</dt>
					<dd data-test="sealing">
						{{ sealingText }}
					</dd>
				</template>
				<template v-if="attachments.length > 0">
					<dt class="text-text-tertiary">{{ t(`${KEY}.attachments`) }}</dt>
					<dd>
						<ul data-test="attachments">
							<li v-for="(file, index) in attachments" :key="index" class="break-all">
								{{ file.filename }}
								<span class="text-text-tertiary">{{ formatCompactFileSize(file.size) }}</span>
							</li>
						</ul>
					</dd>
				</template>
			</template>
			<template v-else>
				<template v-if="'name' in details">
					<dt class="text-text-tertiary">{{ t(`${KEY}.name`) }}</dt>
					<dd class="break-words">{{ details.name }}</dd>
				</template>
				<template v-if="threadSubjects.length > 0">
					<dt class="text-text-tertiary">
						{{ t(`${KEY}.conversation`, threadSubjects.length) }}
					</dt>
					<!-- Every one of them: approval changes them all. Focusable so a
					     keyboard can scroll a long batch. -->
					<dd>
						<ul
							data-test="thread-subjects"
							class="max-h-48 space-y-0.5 overflow-y-auto"
							:tabindex="threadSubjects.length > 1 ? 0 : undefined"
						>
							<li v-for="(subject, index) in threadSubjects" :key="index" class="break-words">
								{{ subject || t(`${KEY}.noSubject`) }}
							</li>
						</ul>
					</dd>
				</template>
				<template v-if="'folderName' in details && details.folderName">
					<dt class="text-text-tertiary">{{ t(`${KEY}.folder`) }}</dt>
					<dd class="break-words">{{ details.folderName }}</dd>
				</template>
				<template v-if="'labelName' in details && details.labelName">
					<dt class="text-text-tertiary">{{ t(`${KEY}.label`) }}</dt>
					<dd class="break-words">{{ details.labelName }}</dd>
				</template>
				<template v-if="until !== undefined">
					<dt class="text-text-tertiary">{{ t(`${KEY}.until`) }}</dt>
					<dd>{{ formatTime(until) }}</dd>
				</template>
			</template>
		</dl>
		<template v-if="isMessage && details && !isDraftGone && !isDraftChanged && !isInaccessible">
			<p
				v-if="newRecipients.length > 0"
				data-test="new-recipients"
				class="mt-3 break-words font-medium text-warning"
			>
				{{
					t(`${KEY}.newRecipients`, { addresses: newRecipients.join(', ') }, newRecipients.length)
				}}
			</p>
			<p v-if="hasHiddenContent" data-test="hidden-content" class="mt-3 font-medium text-error">
				{{ t(`${KEY}.hiddenContent`) }}
			</p>
			<div class="@container">
				<div :class="html ? 'grid gap-3 @2xl:grid-cols-2' : ''">
					<div v-if="html">
						<p class="mt-3 text-xs text-text-tertiary">{{ t(`${KEY}.previewHint`) }}</p>
						<!-- palette-ok: the recipient's paper, not our chrome; the message
						     brings its own colours, so the frame stays white in either theme. -->
						<iframe
							:srcdoc="previewSrcdoc"
							sandbox=""
							referrerpolicy="no-referrer"
							data-test="html-preview"
							:title="t(`${KEY}.preview`)"
							class="mt-2 h-56 w-full rounded border border-border-subtle bg-white"
						/>
					</div>
					<!-- The whole body, never a clip: it is what approval sends. Focusable so a
					     keyboard can scroll it. -->
					<div v-if="'body' in details && details.body">
						<p v-if="html" data-test="full-text-hint" class="mt-3 text-xs text-text-tertiary">
							{{ t(`${KEY}.fullTextHint`) }}
						</p>
						<p
							role="region"
							tabindex="0"
							:aria-label="html ? t(`${KEY}.fullText`) : t(`${KEY}.body`)"
							data-test="body"
							class="whitespace-pre-wrap break-words rounded border border-border-subtle bg-bg-base p-3 text-text-secondary overflow-y-auto"
							:class="html ? 'mt-2 h-56' : 'mt-3 max-h-48'"
						>
							{{ details.body }}
						</p>
					</div>
				</div>
			</div>
			<!-- The text/plain part goes out too; shown when it says something else. -->
			<p
				v-if="'plainTextBody' in details && details.plainTextBody"
				role="region"
				tabindex="0"
				:aria-label="t(`${KEY}.plainTextBody`)"
				data-test="plain-text-body"
				class="mt-3 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded border border-border-subtle bg-bg-base p-3 text-text-secondary"
			>
				{{ details.plainTextBody }}
			</p>
			<!-- A preview shows a link's text, never where it goes: every target, as sent. -->
			<section
				v-if="linkGroups.length > 0"
				role="region"
				tabindex="0"
				:aria-label="t(`${KEY}.links`)"
				data-test="links"
				class="mt-3 max-h-40 overflow-y-auto rounded border border-border-subtle bg-bg-base p-3"
			>
				<h4 class="text-xs font-medium text-text-tertiary">{{ t(`${KEY}.links`) }}</h4>
				<div v-for="group in linkGroups" :key="group.part" class="mt-2 first:mt-1">
					<p v-if="linkGroups.length > 1" class="text-xs text-text-tertiary">
						{{ t(`${KEY}.linkParts.${group.part}`) }}
					</p>
					<ul class="space-y-1.5">
						<li v-for="(link, index) in group.links" :key="index" class="text-xs">
							<p v-if="link.text !== undefined" class="break-words text-text-secondary">
								{{ link.text || t(`${KEY}.linkNoText`) }}
							</p>
							<p class="break-all font-mono text-text-primary">{{ link.href }}</p>
							<p v-if="link.shownHost" data-test="link-mismatch" class="font-medium text-error">
								{{
									t(`${KEY}.linkMismatch`, {
										shown: link.shownHost,
										target: link.host ?? link.href,
									})
								}}
							</p>
						</li>
					</ul>
				</div>
			</section>
		</template>
		<p v-if="notice" role="alert" class="mt-3 text-error">{{ notice }}</p>

		<footer class="mt-4 flex items-center justify-end gap-2">
			<UiButton variant="ghost" type="button" :disabled="busy" @click="emit('reject')">
				{{ t(`${KEY}.reject`) }}
			</UiButton>
			<UiButton type="button" :disabled="!canApprove" :loading="busy" @click="approve">
				{{ approveLabel }}
			</UiButton>
		</footer>
	</article>
</template>
