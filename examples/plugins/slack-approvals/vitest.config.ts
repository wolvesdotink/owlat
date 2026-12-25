import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { localWorkers } from '../../../vitest.shared';

export default defineConfig({
	test: {
		...localWorkers(),
		include: ['src/**/__tests__/**/*.test.ts'],
		environment: 'node',
	},
	resolve: {
		alias: {
			'@owlat/plugin-kit': resolve(__dirname, '../../../packages/plugin-kit/src/index.ts'),
			'@owlat/provider-kit': resolve(__dirname, '../../../packages/provider-kit/src/index.ts'),
			'@owlat/plugin-host': resolve(__dirname, '../../../packages/plugin-host/src/index.ts'),
			'@owlat/shared': resolve(__dirname, '../../../packages/shared/src/index.ts'),
		},
	},
});
