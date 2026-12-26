/** Attachment checks shared by `/scan/attachment` and SMTP submission. */

import { isExecutableExtension, validateFile } from '@owlat/email-scanner/files';
import type { FileValidationResult } from '@owlat/email-scanner';
import { createClamClient, type ClamClient } from '@owlat/email-scanner/clamav';
import type { MtaConfig } from '../config.js';
import { logger } from '../monitoring/logger.js';

/**
 * The ClamAV client, created and health-checked from its first use on. The
 * address is validated at config load.
 */
export function lazyClamClient(config: Pick<MtaConfig, 'clamav'>): () => ClamClient {
	let client: ClamClient | null = null;
	return () => {
		if (!client) {
			const { host, port } = config.clamav;
			client = createClamClient({
				host,
				port,
				failOpen: true,
				poolSize: 3,
				scanTimeout: 30000,
				connectTimeout: 5000,
				logger: (level, message, meta) => {
					if (level === 'error') logger.error(meta ?? {}, message);
					else if (level === 'warn') logger.warn(meta ?? {}, message);
					else logger.info(meta ?? {}, message);
				},
			});
			client.start();
			logger.info({ host, port }, 'ClamAV client initialized');
		}
		return client;
	};
}

/** Judge a file by its name and first bytes. */
export function validateFileBytes(filename: string, bytes: Buffer): FileValidationResult {
	const firstBytes = new Uint8Array(bytes.subarray(0, 32));
	// Probe the ISO 9660 descriptor at offset 0x8001 to catch renamed ISOs.
	const isoProbe =
		bytes.length >= 0x8006 ? new Uint8Array(bytes.subarray(0x8001, 0x8006)) : undefined;
	return validateFile(filename, firstBytes, undefined, bytes.length, isoProbe);
}

/**
 * Why a file of someone's mail is a program or script, or null. A type that is
 * merely not on the upload allowlist is fine: that list has no room for what mail
 * carries besides documents, such as an S/MIME or PGP signature.
 */
export function programFileReason(sentName: string, bytes: Buffer): string | null {
	// Windows drops dots and spaces at the end, and nobody sees the others there.
	// The lookbehind keeps the search linear in a name full of dots.
	const filename = sentName.replace(/(?<![.\s\p{Cc}\p{Cf}])[.\s\p{Cc}\p{Cf}]+$/u, '');
	const type = validateFileBytes(filename, bytes);
	const isProgramName = isExecutableExtension(filename);
	// An installer shares its first bytes with Outlook messages (.msg), slide
	// shows (.pps) and Visio drawings (.vsd), so there the name decides.
	const isOtherOle2 =
		type.detectedType === 'application/x-msi' && /\.[a-z0-9]+$/i.test(filename) && !isProgramName;
	if (type.dangerousType && !isOtherOle2) return type.reason ?? 'Dangerous file type';
	// Whatever the first bytes say: a `.jar` runs with another archive before it.
	return isProgramName ? `Executable file extension: ${filename}` : null;
}

/** Why a file must not be sent, or null. */
export type FileCheck = (filename: string, bytes: Buffer) => Promise<string | null>;

/** The check for a person's own mail client. It refuses programs and malware. */
export function createFileCheck(config: Pick<MtaConfig, 'clamav'>): FileCheck {
	const clam = lazyClamClient(config);
	return async (filename, bytes) => {
		const programReason = programFileReason(filename, bytes);
		if (programReason) return programReason;
		const scan = await clam().scan(bytes);
		if (scan.skipped) logger.warn({ error: scan.error }, 'ClamAV scan skipped — failing open');
		return scan.skipped || scan.clean ? null : `Malware detected: ${scan.virus}`;
	};
}
