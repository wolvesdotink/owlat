/**
 * A WIZARD RAIL SPENDS ONE ACCENT, NOT SIX.
 *
 * DESIGN-LANGUAGE.md rule 1 puts terracotta in *small* quantities and §5 names
 * "terracotta used as a large fill" as the first smell to hunt. The step rail
 * used to break that everywhere at once: completed discs were `bg-brand`, the
 * current disc was `bg-brand/20 … border-2 border-brand`, completed labels were
 * `text-brand` and every passed connector was `bg-brand/30` — on a five-step
 * setup wizard that is up to nine terracotta elements in one 40px-tall strip.
 *
 * Class-level assertions, like PageHeader's: the component ships almost no
 * behaviour, so the recipe IS the contract, and the whole point of the sweep is
 * that a later edit cannot quietly put the fills back.
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import StepIndicator from '../components/ui/StepIndicator.vue';

const STEPS = [
	{ id: 'mode', label: 'Mode', number: 1 },
	{ id: 'features', label: 'Features', number: 2 },
	{ id: 'review', label: 'Review', number: 3 },
];

/** Step 1 done, step 2 current, step 3 upcoming — the interesting middle. */
function mountRail() {
	return mount(StepIndicator, {
		props: {
			steps: STEPS,
			getStepStatus: (id: string) =>
				id === 'mode' ? 'completed' : id === 'features' ? 'current' : 'upcoming',
			isConnectorHighlighted: (index: number) => index === 0,
		},
		global: {},
	});
}

describe('StepIndicator — one accent', () => {
	it('draws the passed connector on the text ladder, not on brand', () => {
		const connector = mountRail().findAll('.h-0\\.5');

		expect(connector[0]?.classes()).toContain('bg-text-primary/30');
		// border-subtle (#f0f0f0) all but vanished on white.
		expect(connector[1]?.classes()).toContain('bg-border-default');
	});

	it('marks the current step with aria-current and names completed steps', () => {
		const w = mountRail();
		const items = w.findAll('li');

		expect(items[1]?.attributes('aria-current')).toBe('step');
		expect(items[0]?.attributes('aria-current')).toBeUndefined();
		expect(items[0]?.find('.sr-only').text()).toContain('completed');
	});

	it('leaves exactly one brand class in the whole rail', () => {
		const w = mountRail();

		const branded = w
			.findAll('*')
			.flatMap((node) => node.classes())
			.filter((name) => name.includes('brand'));

		expect(branded).toEqual(['ring-brand']);
	});
});
