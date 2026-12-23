import { registerClientSimulator } from './registry';

// Outlook Desktop (Word engine): strip border-radius, max-width, CSS animations,
// background-size, media queries on non-VML elements.

/** An @media rule with everything inside it, up to two levels of nested braces. */
const MEDIA_RULE = /@media[^{]*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/gi;

// The media queries go first, while their braces and conditions are intact. A
// value ends at `}` too, so a rule without a trailing `;` keeps its brace and
// the `</style>` after it.
registerClientSimulator('outlookDesktop', (html) =>
	html
		.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, (style) => style.replace(MEDIA_RULE, ''))
		.replace(/border-radius:\s*[^;"}]+/gi, '')
		.replace(/max-width:\s*[^;"}]+/gi, '')
		.replace(/animation[\w-]*:[^;"}]*/gi, '')
		.replace(/background-size:\s*[^;"}]+/gi, '')
		.replace(/<input[^>]*>/gi, '<!-- [outlook: input stripped] -->')
		.replace(/<form[^>]*>[\s\S]*?<\/form>/gi, '<!-- [outlook: form stripped] -->')
);
