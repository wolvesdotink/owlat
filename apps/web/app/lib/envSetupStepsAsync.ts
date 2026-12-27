import { defineAsyncComponent } from 'vue';

/**
 * `EnvSetupSteps`, loaded when a page first shows it: it brings the provider
 * catalog and the credential fields along, which these pages do not need
 * otherwise.
 */
export default defineAsyncComponent({
	loader: () => import('~/components/delivery/EnvSetupSteps.vue'),
	suspensible: false,
});
