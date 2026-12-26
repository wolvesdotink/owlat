import { describe, it, expect, afterEach } from 'vitest';
import {
	simulateClient,
	registerClientSimulator,
	unregisterClientSimulator,
	clientSimulators,
	type ClientSimulator,
} from '../simulators';
import type { TargetClient } from '../types';

// =============================================================================
// Bucket 2 — Contract: every simulator returns a string for any HTML input
// =============================================================================
describe('clientSimulators — every installed simulator satisfies the ClientSimulator contract', () => {
	describe.each([...clientSimulators.entries()])('simulator "%s"', (client, simulator) => {
		it('returns a string for any HTML input', () => {
			expect(typeof simulator('')).toBe('string');
			expect(typeof simulator('<html><body>x</body></html>')).toBe('string');
			expect(typeof simulator('<input/>')).toBe('string');
		});

		it('is pure: same input → same output', () => {
			const a = simulator('<p>same</p>');
			const b = simulator('<p>same</p>');
			expect(a).toBe(b);
		});
	});
});

// =============================================================================
// Bucket 3 — Extension proof: a third-party simulator is dispatched identically
// =============================================================================
describe('clientSimulators — extension proof', () => {
	const installed: TargetClient[] = [];
	afterEach(() => {
		while (installed.length > 0) unregisterClientSimulator(installed.pop()!);
	});

	it('registers a custom simulator and simulateClient invokes it', () => {
		const upperCase: ClientSimulator = (html) => html.toUpperCase();
		registerClientSimulator('aolMail' as TargetClient, upperCase);
		installed.push('aolMail' as TargetClient);

		const out = simulateClient('<p>hello</p>', 'aolMail' as TargetClient);
		expect(out).toBe('<P>HELLO</P>');
	});

	it('registering an existing client overrides the built-in', () => {
		const original = clientSimulators.get('gmail')!;
		registerClientSimulator('gmail', () => 'overridden');
		try {
			expect(simulateClient('<p>x</p>', 'gmail')).toBe('overridden');
		} finally {
			registerClientSimulator('gmail', original);
		}
	});

	it('unregister restores fall-through (no simulator → pass through)', () => {
		// Save built-in, remove it, assert pass-through, restore it
		const original = clientSimulators.get('gmail')!;
		unregisterClientSimulator('gmail');
		try {
			expect(simulateClient('<p>x</p>', 'gmail')).toBe('<p>x</p>');
		} finally {
			registerClientSimulator('gmail', original);
		}
	});
});
