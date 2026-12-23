/**
 * Well-known email-client platform limits — the single source of truth shared by
 * the email-renderer's size analyzer and the builder preview's Size tab. (The
 * previewer avoids depending on the heavy email-renderer package but can take
 * these constants from @owlat/shared.)
 */

/** Gmail clips the message ("view entire message" link) above ~102 KB of HTML. */
export const GMAIL_CLIP_BYTES = 102 * 1024;

/**
 * Gmail reads at most this many characters of CSS, counted over all `<style>`
 * blocks of a message. It drops the block that crosses the limit and every
 * block after it.
 */
export const GMAIL_CSS_LIMIT_CHARS = 16_384;

/** 75% early-warning threshold for the Gmail CSS limit. */
export const GMAIL_CSS_WARNING_CHARS = 12_288;
