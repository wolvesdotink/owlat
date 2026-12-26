import { splitDeclarations } from '../simulators/css';

const IMPORTANT = /\s*!\s*important\s*$/i;

/**
 * Declarations in the order a style attribute needs them. GMX, WEB.DE and
 * Orange drop a declaration with `!important`, and Outlook on Windows ignores
 * one in a style attribute, so each comes after a copy without it. They go
 * last, where the copies win over the declarations `!important` outranks.
 */
export const withPlainCopies = (declarations: readonly string[]): string[] => [
	...declarations.filter((text) => !IMPORTANT.test(text)),
	...declarations.flatMap((text) =>
		IMPORTANT.test(text) ? [text.replace(IMPORTANT, ''), text] : []
	),
];

/** Sanitized `html` with those copies in its style attributes. */
export const copyImportantStyles = (html: string): string =>
	html.replace(/<[a-z](?:[^>"]|"[^"]*")*>/gi, (tag) =>
		tag.replace(/ style="([^"]*!important[^"]*)"/i, (_attribute, css: string) => {
			const declarations = splitDeclarations(css).filter((text) => text.trim());
			return ` style="${withPlainCopies(declarations).join(';')}"`;
		})
	);
