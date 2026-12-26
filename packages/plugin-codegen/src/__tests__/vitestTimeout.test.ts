import { describe, expect, it } from 'vitest';
import type { ViteUserConfig } from 'vitest/config';
import vitestConfig from '../../vitest.config';
import { PARALLEL_GATE_TIMEOUT_MS } from '../../../../vitest.timeouts';

describe('plugin-codegen vitest timeout budget', () => {
	const config = vitestConfig as ViteUserConfig;

	it('takes its budget from the shared root budget rather than a local literal', () => {
		expect(config.test?.testTimeout).toBe(PARALLEL_GATE_TIMEOUT_MS);
		expect(config.test?.hookTimeout).toBe(PARALLEL_GATE_TIMEOUT_MS);
	});
});
