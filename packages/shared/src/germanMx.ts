/**
 * The DNS suffixes the two large German mailbox operators receive mail under.
 * A business domain hosted there has the same MX hosts as the consumer domains.
 *
 * GMX, WEB.DE and mail.com are one key. 1&1 Mail & Media runs all three on one
 * mail platform, and their postmaster sites publish the same sender rules word
 * for word. Three separate budgets would add up to three times the rate at a
 * single receiver.
 *
 * 1&1 and IONOS hosting (`kundenserver.de`, `ionos.de`, `perfora.net`) is left
 * out on purpose. Its servers run the same software for a sister company, but
 * no published rule says that it counts senders together with GMX. Those
 * domains keep their own per-domain budget.
 *
 * `t-online.de` covers the consumer hosts and `*.tld.t-online.de`, where
 * Telekom receives mail for customer domains. Telekom's own corporate mail uses
 * other hosts and is not part of this provider.
 */
export const GMX_MX_SUFFIXES = ['gmx.net', 'web.de', 'mail.com'] as const;
export const TONLINE_MX_SUFFIXES = ['t-online.de', 'magenta.de'] as const;
