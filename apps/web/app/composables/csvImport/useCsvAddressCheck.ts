/**
 * The CSV import's address check: what the preview says about the addresses the
 * file is about to import, and the operator's choice to leave out the ones
 * whose domain cannot receive mail.
 *
 * The domain answers come from DNS through the caller's `CheckDomainsFn`. The
 * import never waits for them: until they are in, nothing can be left out and
 * every address is imported.
 */
import type { ComputedRef } from 'vue';
import type { CheckDomainsFn, NotImportedRow } from '~/composables/csvImport/types';
import type { PreparedRow } from '~/utils/csvImportMapping';
import { flagImportAddresses, importDomainOf } from '~/utils/importAddressFlags';

/** Domains per call; the backend refuses more. */
const DOMAINS_PER_CHECK = 250;
/** Domains checked per file, the most used first. The rest count as not checked. */
const MAX_CHECKED_DOMAINS = 5000;

export function useCsvAddressCheck(preparedRows: ComputedRef<PreparedRow[]>) {
	// Answers for this file, kept while the operator moves between steps.
	const undeliverable = shallowRef<ReadonlySet<string>>(new Set());
	const unknown = shallowRef<ReadonlySet<string>>(new Set());
	const answered = new Set<string>();
	const isChecking = ref(false);
	/** Off until the operator ticks it: no address is dropped without a decision. */
	const leaveOutUndeliverable = ref(false);
	let currentRun = 0;

	const validRows = computed(() => preparedRows.value.filter((row) => row.status === 'valid'));
	const flags = computed(() =>
		flagImportAddresses(validRows.value.map((row) => row.contact.email))
	);
	const undeliverableDomains = computed(() =>
		flags.value.domains.filter(({ domain }) => undeliverable.value.has(domain))
	);
	const addressCount = (entries: readonly { count: number }[]) =>
		entries.reduce((sum, entry) => sum + entry.count, 0);
	const undeliverableCount = computed(() => addressCount(undeliverableDomains.value));
	const unknownCount = computed(() =>
		addressCount(flags.value.domains.filter(({ domain }) => unknown.value.has(domain)))
	);

	const isLeftOut = (email: string) =>
		leaveOutUndeliverable.value && undeliverable.value.has(importDomainOf(email));
	const leftOutRows = computed<Pick<NotImportedRow, 'row' | 'email'>[]>(() =>
		leaveOutUndeliverable.value
			? validRows.value
					.filter(({ contact }) => isLeftOut(contact.email))
					.map(({ row, contact }) => ({ row, email: contact.email }))
			: []
	);

	const resetAddressCheck = () => {
		currentRun++;
		undeliverable.value = new Set();
		unknown.value = new Set();
		answered.clear();
		isChecking.value = false;
		leaveOutUndeliverable.value = false;
	};

	/** Ask for the domains not answered yet. Never rejects; a failure leaves them unknown. */
	const checkDomains = async (check: CheckDomainsFn): Promise<void> => {
		const run = ++currentRun;
		const pending = flags.value.domains
			.map(({ domain }) => domain)
			.filter((domain) => !answered.has(domain));
		isChecking.value = pending.length > 0;
		if (pending.length === 0) return;
		// The choice was made for the addresses listed then, not for new ones.
		leaveOutUndeliverable.value = false;

		const settle = (domains: string[], answer: { undeliverable: string[]; unknown: string[] }) => {
			for (const domain of domains) answered.add(domain);
			undeliverable.value = new Set([...undeliverable.value, ...answer.undeliverable]);
			unknown.value = new Set([...unknown.value, ...answer.unknown]);
		};

		let next = 0;
		while (next < Math.min(pending.length, MAX_CHECKED_DOMAINS)) {
			const batch = pending.slice(next, next + DOMAINS_PER_CHECK);
			const answer = await check(batch).catch(() => null);
			if (run !== currentRun) return;
			// A batch without a single answer means DNS or the backend is not
			// answering; the next batches would only wait for the same.
			if (!answer || answer.unknown.length >= batch.length) break;
			settle(batch, answer);
			next += batch.length;
		}
		const rest = pending.slice(next);
		settle(rest, { undeliverable: [], unknown: rest });
		isChecking.value = false;
	};

	return {
		addressCheck: {
			isChecking,
			flags,
			undeliverableDomains,
			undeliverableCount,
			unknownCount,
			leaveOutUndeliverable,
			leftOutRows,
			checkDomains,
		},
		isLeftOut,
		resetAddressCheck,
	};
}
