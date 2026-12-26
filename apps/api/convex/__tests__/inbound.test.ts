import { describe, it, expect } from 'vitest';
import { normalizeSubject, extractNameFromEmail } from '../inbox/messages';

// ============ normalizeSubject ============

describe('normalizeSubject', () => {
	it('strips FW: prefix', () => {
		expect(normalizeSubject('FW: Meeting Notes')).toBe('meeting notes');
	});

	it('trims whitespace', () => {
		expect(normalizeSubject('  Hello  ')).toBe('hello');
	});

	it('handles various spacing around prefix', () => {
		expect(normalizeSubject('Re :  Hello')).toBe('hello');
	});

	it('returns empty string for only prefix', () => {
		expect(normalizeSubject('Re:')).toBe('');
	});

	it('returns empty string for empty input', () => {
		expect(normalizeSubject('')).toBe('');
	});
});

// ============ extractEmail ============

// ============ extractNameFromEmail ============

describe('extractNameFromEmail', () => {
	it('extracts first name from "First Last <email>" format', () => {
		expect(extractNameFromEmail('John Doe <john@example.com>')).toBe('John');
	});

	it('returns undefined when no name present', () => {
		expect(extractNameFromEmail('<john@example.com>')).toBeUndefined();
	});

	it('handles quoted names', () => {
		expect(extractNameFromEmail('"John Doe" <john@example.com>')).toBe('John');
	});

	it('returns undefined for plain email without name', () => {
		expect(extractNameFromEmail('john@example.com')).toBeUndefined();
	});
});
