/**
 * The merged SPF record to suggest in the open domain panel. A domain that is
 * not verified yet may already publish an SPF record of its own, and a second
 * `v=spf1` beside it is a PermError (RFC 7208 §3.2).
 */
import type { Ref } from 'vue';
import { api } from '@owlat/api';
import type { Id } from '@owlat/api/dataModel';
import type { SpfCoexistenceSuggestion } from '@owlat/shared/spf';

interface SpfDomain {
	_id: Id<'domains'>;
	status: string;
	dnsRecords: { spf?: { value: string } };
}

export function useSpfCoexistence(options: {
	expandedDomainId: Readonly<Ref<Id<'domains'> | null>>;
	domains: () => readonly SpfDomain[];
}) {
	const { t } = useI18n();
	const spfCoexistence = ref<SpfCoexistenceSuggestion | null>(null);

	const { run: suggestMergedSpf } = useBackendOperation(api.domains.setupLookups.suggestMergedSpf, {
		label: () => t('shared.useSpfCoexistence.operation'),
		type: 'action',
		announce: false,
		// Only a hint: without an answer the panel shows the record as it is.
		onError: () => true,
	});

	const openDomain = computed(() => {
		const domain = options.domains().find((row) => row._id === options.expandedDomainId.value);
		return domain && domain.status !== 'verified' && domain.dnsRecords.spf ? domain : null;
	});

	// The list is live, so watch what the answer depends on, not the row.
	watch(
		[() => openDomain.value?._id, () => openDomain.value?.dnsRecords.spf?.value] as const,
		async ([domainId], _previous, onCleanup) => {
			let isStale = false;
			onCleanup(() => {
				isStale = true;
			});
			spfCoexistence.value = null;
			if (!domainId) return;
			const result = await suggestMergedSpf({ domainId });
			if (!isStale && result.ok) spfCoexistence.value = result.result;
		},
		{ immediate: true }
	);

	return { spfCoexistence };
}
