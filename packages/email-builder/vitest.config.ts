import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'path';
import { directBarrelImports } from '../../vitest.barrels';
import { PARALLEL_GATE_TIMEOUT_MS } from '../../vitest.timeouts';
import { localWorkers, packageCoverage } from '../../vitest.shared';

export default defineConfig({
	plugins: [vue(), directBarrelImports(['@coolicons/vue'])],
	test: {
		...localWorkers(),
		include: ['src/**/__tests__/**/*.test.ts'],
		environment: 'node',
		setupFiles: ['src/__tests__/setup.ts'],
		// The email-block host tests deliberately reload the whole module graph
		// (`vi.resetModules()` + dynamic import) on every test, because the block
		// registries are module-level one-way latches. That fixed setup cost is
		// milliseconds in isolation but seconds once the root `ci:test` gate runs all
		// turbo test tasks in parallel, which blew vitest's 5000ms default and made
		// the release gate flake. Size the budget for the reload, not for an idle
		// machine. Asserted by src/__tests__/vitestTimeout.test.ts.
		testTimeout: PARALLEL_GATE_TIMEOUT_MS,
		hookTimeout: PARALLEL_GATE_TIMEOUT_MS,
		coverage: packageCoverage({ lines: 76 }),
	},
	resolve: {
		alias: {
			// Both contract packages ship built `dist` entries; resolve the pair to
			// source so plugin-kit's provider-kit re-exports need no prior build.
			'@owlat/plugin-kit': resolve(__dirname, '../plugin-kit/src/index.ts'),
			'@owlat/provider-kit': resolve(__dirname, '../provider-kit/src/index.ts'),
		},
	},
});
