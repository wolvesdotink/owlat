import { defineConfig } from 'vitest/config';
import { localWorkers, packageCoverage } from '../../vitest.shared';

export default defineConfig({
	test: {
		...localWorkers(),
		include: ['test/**/*.test.ts'],
		globals: false,
		coverage: packageCoverage({ lines: 96, exclude: ['test/**'] }),
	},
});
