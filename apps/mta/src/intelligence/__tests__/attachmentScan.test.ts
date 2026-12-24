import { beforeEach, describe, expect, it, vi } from 'vitest';

const scan = vi.hoisted(() => vi.fn());
vi.mock('@owlat/email-scanner/clamav', () => ({
	createClamClient: () => ({ start: vi.fn(), scan }),
}));

import { createFileCheck } from '../attachmentScan.js';

const check = createFileCheck({ clamav: { host: 'localhost', port: 3310 } });
const OLE2 = Buffer.from('d0cf11e0a1b11ae1'.padEnd(64, '0'), 'hex');

beforeEach(() => {
	scan.mockReset().mockResolvedValue({ clean: true, skipped: false });
});

describe('the file check of a submitted message', () => {
	it.each(['mail.msg', 'talk.pps', 'plan.vsd'])('scans %s and lets it go out', async (name) => {
		expect(await check(name, OLE2)).toBeNull();
		expect(scan).toHaveBeenCalledWith(OLE2);
	});

	it.each(['setup.msi', 'patch.msp', 'installer', ''])(
		'refuses an installer named "%s"',
		async (name) => {
			expect(await check(name, OLE2)).toMatch(/Dangerous file type/);
		}
	);

	it('refuses a program under any name and malware', async () => {
		expect(await check('photo.msg', Buffer.from('MZ'.padEnd(64, '\0')))).toMatch(/Dangerous/);
		scan.mockResolvedValue({ clean: false, skipped: false, virus: 'Test' });
		expect(await check('mail.msg', OLE2)).toBe('Malware detected: Test');
	});
});
