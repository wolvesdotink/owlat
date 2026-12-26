import { headerBytesToText } from '@owlat/mail-message/parse/headers';

const NON_ASCII = /[\x80-\xff]/;

/**
 * A Content-Type or Content-Disposition with its 8-bit parameters in the RFC 2231
 * form, since a parameter cannot be an encoded word.
 */
export function encodeParameters(value: string): string {
	return value
		.replace(
			/([^\s;="*]+)=("(?:[^"\\]|\\[^])*"|[^\s;"]+)/g,
			(parameter: string, attribute: string, quoted: string) => {
				if (!NON_ASCII.test(quoted)) return parameter;
				// The client wrote the RFC 2231 form as well, which readers prefer.
				if (value.toLowerCase().includes(`${attribute.toLowerCase()}*`)) {
					return parameter.replace(/[\x80-\xff]+/g, '_');
				}
				const text = quoted
					.replace(/^"|"$/g, '')
					.replace(/\r\n(?=[ \t])/g, '')
					.replace(/\\([^])/g, '$1');
				return `${attribute}*=UTF-8''${percentEncode(Buffer.from(headerBytesToText(text)))}`;
			}
		)
		.replace(/[\x80-\xff]/g, (byte) => percentEncode(Buffer.from(byte, 'latin1')));
}

function percentEncode(bytes: Buffer): string {
	return bytes
		.toString('latin1')
		.replace(
			/[^A-Za-z0-9._-]/g,
			(byte) => `%${byte.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
		);
}
