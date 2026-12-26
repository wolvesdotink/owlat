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
// Bucket 1 — Unit: registry lifecycle for clientSimulators
// =============================================================================
describe('clientSimulators — registry lifecycle', () => {
	it('every built-in client is registered at module load', () => {
		expect(clientSimulators.keys().sort()).toEqual([
			'appleMail',
			'fastmail',
			'gmail',
			'gmailOtherAccount',
			'gmxAndroid',
			'gmxIos',
			'gmxWeb',
			'hey',
			'laPoste',
			'orange',
			'outlookDesktop',
			'outlookNew',
			'protonMail',
			'samsungMail',
			'thunderbird',
			'yahooMail',
		]);
	});

	it('registerClientSimulator → simulateClient dispatches the new simulator', () => {
		const original = clientSimulators.get('gmail')!;
		registerClientSimulator('gmail' as TargetClient, () => 'STUB');
		try {
			expect(simulateClient('<html>x</html>', 'gmail')).toBe('STUB');
		} finally {
			registerClientSimulator('gmail', original);
		}
	});
});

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

// =============================================================================
// Bucket 4 — Failure modes
// =============================================================================
describe('clientSimulators — failure modes', () => {
	it('unknown clients pass HTML through unchanged', () => {
		const html = '<p>untouched</p>';
		expect(simulateClient(html, 'nonexistent' as TargetClient)).toBe(html);
	});

	it('passes an empty string through every built-in simulator without throwing', () => {
		for (const [, simulator] of clientSimulators.entries()) {
			expect(() => simulator('')).not.toThrow();
		}
	});
});
