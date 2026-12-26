/**
 * The note at the top of a forward that lacks something the original had. It is
 * written for the recipient, who cannot see the mailbox, in the language of the
 * mailbox owner, the only one known here.
 */

import { escapeHtml } from '@owlat/shared/html';
import type { AppLocale } from '@owlat/shared/appLocales';
import { systemEmailLocale } from '../lib/systemEmailCopy';

/** Why one file of the original is not in the forward. */
export type FileOmission = 'malware' | 'program' | 'unscanned' | 'size' | 'count' | 'unreadable';

export type ForwardOmission =
	| { reason: FileOmission; filename: string }
	/** The stored text is gone; parts of the MIME tree cannot be read; the files are in ciphertext. */
	| { reason: 'text' | 'parts' | 'encrypted' };

interface NoteCopy {
	intro: (mailbox: string) => string;
	file: Record<FileOmission, string>;
	text: string;
	parts: string;
	encrypted: string;
	more: (count: number) => string;
}

const COPY: Record<AppLocale, NoteCopy> = {
	en: {
		intro: (mailbox) =>
			`Owlat forwarded this message from ${mailbox}, but not all of it. The original is in that mailbox.`,
		file: {
			malware: 'malware was found in it',
			program: 'programs and scripts are not forwarded',
			unscanned: 'it could not be checked for malware',
			size: 'the message would have become too large',
			count: 'the message has too many files',
			unreadable: 'it could not be read',
		},
		text: 'The text of the message could not be read.',
		parts: 'Some parts of the message could not be read.',
		encrypted:
			'The original was encrypted. If files came with it, they are only inside the attached encrypted part.',
		more: (count) => `Other files left out: ${count}`,
	},
	de: {
		intro: (mailbox) =>
			`Owlat hat diese Nachricht aus ${mailbox} weitergeleitet, aber nicht vollständig. Das Original liegt in diesem Postfach.`,
		file: {
			malware: 'darin wurde Schadsoftware gefunden',
			program: 'Programme und Skripte werden nicht weitergeleitet',
			unscanned: 'konnte nicht auf Schadsoftware geprüft werden',
			size: 'die Nachricht wäre zu groß geworden',
			count: 'die Nachricht hat zu viele Dateien',
			unreadable: 'konnte nicht gelesen werden',
		},
		text: 'Der Text der Nachricht konnte nicht gelesen werden.',
		parts: 'Einige Teile der Nachricht konnten nicht gelesen werden.',
		encrypted:
			'Das Original war verschlüsselt. Falls Dateien dabei waren, stecken sie nur im angehängten verschlüsselten Teil.',
		more: (count) => `Weitere fehlende Dateien: ${count}`,
	},
};

/** Files listed by name. A sender can put hundreds into one message. */
const MAX_NAMED_FILES = 20;
const MAX_NAME_CHARS = 120;

/** A sender-chosen name on one line, without characters that reorder the text around it. */
function shownName(filename: string): string {
	const name = [...filename.replace(/[\p{Cc}\p{Cf}]/gu, ' ')];
	return name.length > MAX_NAME_CHARS
		? `${name.slice(0, MAX_NAME_CHARS).join('')}…`
		: name.join('');
}

/** The note as text and as HTML. */
export function forwardNote(
	omissions: readonly ForwardOmission[],
	mailboxAddress: string,
	storedLocale: string | null
): { text: string; html: string } {
	const copy = COPY[systemEmailLocale(storedLocale ?? undefined)];
	const files = omissions.flatMap((omission) =>
		'filename' in omission ? [`${shownName(omission.filename)}: ${copy.file[omission.reason]}`] : []
	);
	const lines = [
		...omissions.flatMap((omission) => ('filename' in omission ? [] : [copy[omission.reason]])),
		...files.slice(0, MAX_NAMED_FILES),
		...(files.length > MAX_NAMED_FILES ? [copy.more(files.length - MAX_NAMED_FILES)] : []),
	];
	const intro = copy.intro(mailboxAddress);
	return {
		text: [intro, '', ...lines.map((line) => `- ${line}`)].join('\n'),
		html: `<div style="border:1px solid #cccccc;padding:12px;margin-bottom:16px"><p>${escapeHtml(intro)}</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul></div>`,
	};
}
