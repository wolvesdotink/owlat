import { apiFetch } from '~/lib/csrfFetch';
import { updateFailureMessage } from '~/lib/systemUpdate';
import { redactSecrets } from '~/utils/redactSecrets';

/** What `applyServerEnv` answers (`server/utils/serverEnv.ts`). */
type ServerEnvOutcome =
	| { ok: false; reason: 'unavailable' | 'busy' | 'failed'; detail: string }
	| { ok: true; live: boolean; mtaPending?: true; notSaved?: string };

export interface ServerSettingsNotice {
	/** `unavailable`: only the `.env` file can take this change. */
	kind: 'saved' | 'attention' | 'error' | 'unavailable';
	message: string;
}

/** Save environment variables through the server, and say how it went. */
export function useServerSettings() {
	const { t } = useI18n();
	const isSaving = ref(false);
	const notice = ref<ServerSettingsNotice | null>(null);

	async function post(
		url: '/api/system/server-settings' | '/api/system/push-keys',
		body: { values: Record<string, string> } | undefined
	): Promise<boolean> {
		if (isSaving.value) return false;
		isSaving.value = true;
		notice.value = null;
		try {
			const outcome = await apiFetch<ServerEnvOutcome>(url, { method: 'POST', body });
			notice.value = describe(outcome);
			redact(body);
			return outcome.ok;
		} catch (error) {
			const message = updateFailureMessage(error, t('shared.serverSettings.failedGeneric'));
			notice.value = { kind: 'error', message: t('shared.serverSettings.failed', { message }) };
			redact(body);
			return false;
		} finally {
			isSaving.value = false;
		}
	}

	/** A server message may quote back the value it refused. */
	function redact(body: { values: Record<string, string> } | undefined): void {
		if (!notice.value || !body) return;
		const message = redactSecrets(notice.value.message, Object.values(body.values));
		notice.value = { ...notice.value, message };
	}

	function describe(outcome: ServerEnvOutcome): ServerSettingsNotice {
		if (!outcome.ok) {
			if (outcome.reason === 'unavailable') {
				return { kind: 'unavailable', message: t('shared.serverSettings.unavailable') };
			}
			return {
				kind: 'error',
				message:
					outcome.reason === 'busy'
						? t('shared.serverSettings.busy')
						: t('shared.serverSettings.failed', { message: outcome.detail }),
			};
		}
		if (outcome.notSaved !== undefined) {
			return {
				kind: 'attention',
				message: t('shared.serverSettings.notSaved', { message: outcome.notSaved }),
			};
		}
		if (!outcome.live || outcome.mtaPending) {
			return { kind: 'attention', message: t('shared.serverSettings.needsApply') };
		}
		return { kind: 'saved', message: t('shared.serverSettings.saved') };
	}

	return {
		isSaving,
		notice,
		/** An empty value removes the variable. */
		save: (values: Record<string, string>) => post('/api/system/server-settings', { values }),
		createPushKeys: () => post('/api/system/push-keys', undefined),
	};
}
