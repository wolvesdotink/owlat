import { describe, expect, it } from 'vitest';
import { trustHold } from '../senderTrust';

describe('trustHold', () => {
	const hold = (filename: string) =>
		trustHold(
			{
				fromAddress: 'news@sender.example',
				dmarcResult: 'pass',
				dkimResult: 'pass',
				dkimSigningDomain: 'sender.example',
				virusVerdict: 'clean',
				attachments: [{ filename }],
			},
			{ text: 'Notes' }
		);

	it('sees a program behind trailing dots and blanks, however many', () => {
		expect(hold('a.exe. .')).toBe('attachment');
		expect(hold(`a.exe${'.'.repeat(400_000)}`)).toBe('attachment');
		expect(hold(`a${'.'.repeat(400_000)}txt`)).toBeNull();
	});
});
