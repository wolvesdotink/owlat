// Its own file because the dashboard page uses it: a value import from
// `sendReadiness` would add that whole module to the page's bundle.
import type { SendingReadiness } from '~/lib/sendReadiness';

/** What the warm-up leaves for today. Limits of a delivery provider are not warm-up capacity. */
export function warmupCapacityToday(readiness: SendingReadiness | null | undefined): number | null {
	return readiness?.capped && readiness.relayPerDay === undefined ? readiness.today : null;
}
