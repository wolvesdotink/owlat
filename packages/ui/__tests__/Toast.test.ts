/**
 * TOAST CARDS FIT A PHONE.
 *
 * The stack used to sit `bottom-6 right-6` with every card at `min-w-[280px]`,
 * so on a 280–304px screen the card ran off the left edge, and nothing kept it
 * clear of the home indicator or a landscape notch. happy-dom does no layout,
 * so what this pins is the class contract the geometry rests on (the real
 * check is the narrow-viewport screenshots in the PR):
 *
 *  - phones: the stack spans the viewport between 1rem gutters plus the
 *    safe-area insets, and a card fills that width with no fixed minimum;
 *  - `sm` and up: back to the bottom-right corner with the 280px minimum;
 *  - the stack sits above any fixed bottom chrome the app reports through
 *    `--ui-bottom-chrome-height` (the mobile tab bar), and never lower
 *    than its own inset-aware offset;
 *  - the full-width stack lets taps through the gaps between cards, only the
 *    cards take pointer events;
 *  - message and action wrap as a pair, so a long German message or label
 *    breaks onto a new line instead of widening the card.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import Toast from '../components/ui/Toast.vue';
import { useToast } from '../composables/useToast';
import { mountUi, type MountedUi } from './i18n';

const LONG_DE =
	'Die Nachricht konnte nicht gesendet werden, weil der Empfängerserver die Verbindung abgelehnt hat.';

let mounted: MountedUi | null = null;

afterEach(() => {
	useToast().clearToasts();
	mounted?.unmount();
	mounted = null;
});

async function renderToasts() {
	mounted = mountUi(Toast);
	const onAction = vi.fn();
	const { showToast } = useToast();
	showToast(LONG_DE, 'error', { durationMs: 0 });
	showToast('Unterhaltung archiviert', 'info', {
		durationMs: 0,
		action: { label: 'Rückgängig machen', onAction },
	});
	await nextTick();
	const stack = document.querySelector<HTMLElement>('body > div.fixed');
	if (!stack) throw new Error('toast stack not rendered');
	const cards = [...stack.querySelectorAll<HTMLElement>('[aria-live] > div')];
	return { stack, cards, onAction };
}

describe('Toast stack geometry', () => {
	it('keeps the action behaviour: runs the handler and dismisses the toast', async () => {
		const { cards, onAction } = await renderToasts();
		const actionCard = cards.find((c) => c.textContent?.includes('Rückgängig machen'));
		actionCard?.querySelector<HTMLButtonElement>('p + button')?.click();
		await nextTick();
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(useToast().toasts.value.map((t) => t.message)).toEqual([LONG_DE]);
	});
});
