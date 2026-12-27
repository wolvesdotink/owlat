/**
 * Stands in for `components/delivery/EnvSetupSteps.vue` in suites about the
 * page around it: which variables it asks for, and whether they are set. The
 * form itself is covered by `EnvSetupSteps.test.ts`.
 */
import { defineComponent, h, type PropType } from 'vue';

export default defineComponent({
	props: {
		variables: { type: Array as PropType<readonly string[]>, required: true },
		connected: { type: Boolean, required: true },
	},
	emits: ['refresh'],
	setup(props, { emit }) {
		return () =>
			h('button', {
				type: 'button',
				'data-testid': 'env-setup-steps',
				'data-variables': props.variables.join(),
				'data-connected': String(props.connected),
				onClick: () => emit('refresh'),
			});
	},
});
