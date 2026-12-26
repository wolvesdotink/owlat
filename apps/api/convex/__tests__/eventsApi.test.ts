import { describe, it, expect } from 'vitest';
import { generateEventId } from '../automations/triggers';

describe('generateEventId', () => {
	it('should contain only alphanumeric characters after prefix', () => {
		const id = generateEventId();
		const afterPrefix = id.slice(4);
		expect(afterPrefix).toMatch(/^[a-z0-9]+$/);
	});

	it('should have reasonable length', () => {
		const id = generateEventId();
		// evt_ prefix (4) + base36 timestamp (~8-9 chars) + random (~8 chars) = ~20-21
		expect(id.length).toBeGreaterThan(10);
		expect(id.length).toBeLessThan(30);
	});

	it('should generate unique IDs', () => {
		const ids = new Set<string>();
		for (let i = 0; i < 100; i++) {
			ids.add(generateEventId());
		}
		expect(ids.size).toBe(100);
	});
});
