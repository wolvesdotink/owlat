/**
 * POST /api/setup/sending-check
 *
 * Checks from this server whether it can send mail itself: outgoing port 25,
 * reverse DNS and the public blocklists. The email step of the setup wizard
 * calls it while the operator chooses between the own mail server and a relay.
 *
 * Same gate as the other setup endpoints: setup mode plus the one-time setup
 * token, because each call opens connections to third parties.
 *
 * Body: { ips?: string }, the comma-separated sending addresses typed so far.
 * Response: the `SendingPreflight` report. A check that could not run is part
 * of the report, not an error.
 */

import { v } from 'convex/values';
import { runSendingPreflight, type SendingPreflight } from '@owlat/shared/sendingPreflight';
import { readJsonBody } from '~~/server/utils/jsonBody';

export default defineEventHandler(async (event): Promise<SendingPreflight> => {
	if (process.env['OWLAT_SETUP_MODE'] !== 'true') {
		throw createError({ statusCode: 403, message: 'Setup mode is not active.' });
	}
	requireSetupToken(event);

	const { ips } = await readJsonBody(event, v.object({ ips: v.optional(v.string()) }), {
		emptyBody: {},
	});
	return await runSendingPreflight((ips ?? '').split(','));
});
