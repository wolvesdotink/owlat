/**
 * Hono HTTP Server setup
 *
 * Mounts all routes with authentication middleware.
 */

import { Hono, type Context } from 'hono';
import type { Queue } from 'groupmq';
import type Redis from 'ioredis';
import type { EmailJob } from './types.js';
import type { MtaConfig } from './config.js';
import type { OrgCredential } from './auth/credentials.js';
import { lookupCredential } from './auth/credentials.js';
import { secretMatches } from '@owlat/shared/constantTimeEqual';
import { createSendHandler, createSendReceiptHandler } from './routes/send.js';
import { createSendContentHandler } from './routes/sendContent.js';
import { createHealthHandler, createMetricsHandler } from './routes/health.js';
import { createCredentialRoutes } from './routes/credentials.js';
import { createOrgLimitsRoutes } from './routes/orgLimits.js';
import { createSuppressionRoutes } from './routes/suppression.js';
import { createDkimRoutes } from './routes/dkim.js';
import { createOutboundTlsRoutes } from './routes/outboundTls.js';
import { createPoolRulesRoutes } from './routes/poolRules.js';
import { createIpAuditRoutes } from './routes/ipAudit.js';
import { createDnsblAccessRoutes } from './routes/dnsblAccess.js';
import { createDomainBlocklistRoutes } from './routes/domainBlocklists.js';
import { createProviderHoldRoutes } from './routes/providerHolds.js';
import { createOutboundIdentityRoutes } from './routes/outboundIdentity.js';
import { createInboundRoutes } from './routes/inboundRoutes.js';
import { createMailboxRoutes } from './routes/mailboxes.js';
import { createDeliveryLogRoutes } from './routes/deliveryLogs.js';
import { createQueueRoutes } from './routes/queue.js';
import { createDlqRoutes } from './routes/dlq.js';
import { createIspProfileRoutes } from './routes/ispProfiles.js';
import { createIpReputationRoutes } from './routes/ipReputation.js';
import { createScanRoutes } from './routes/scan.js';
import { logger } from './monitoring/logger.js';
import { createRoutingDecisionHandler } from './routes/routingDecision.js';

/** Auth context set by the authentication middleware */
export interface AuthContext {
	/** True when authenticated with the master MTA_API_KEY */
	isMasterKey: boolean;
	/** Set when authenticated with a per-org credential */
	orgCredential?: OrgCredential;
}

/**
 * Create the Hono HTTP app with all routes
 */
export function createApp(
	queue: Queue<EmailJob>,
	redis: Redis,
	config: MtaConfig,
	currentSmtpTlsCert?: () => string | undefined
): Hono {
	const app = new Hono();

	// ── Authentication middleware for /send routes ──
	const authMiddleware = async (c: Context, next: () => Promise<void>) => {
		const authHeader = c.req.header('Authorization');
		const token = authHeader?.replace('Bearer ', '');

		if (!token) {
			logger.warn({ ip: c.req.header('x-forwarded-for') }, 'Unauthorized API request');
			return c.json({ error: 'Unauthorized' }, 401);
		}

		// Check master key first (constant-time to avoid timing side-channels)
		if (secretMatches(token, config.apiKey)) {
			c.set('auth', { isMasterKey: true } satisfies AuthContext);
			await next();
			return;
		}

		// Check per-org credential
		const credential = await lookupCredential(redis, token);
		if (credential) {
			c.set('auth', { isMasterKey: false, orgCredential: credential } satisfies AuthContext);
			await next();
			return;
		}

		logger.warn({ ip: c.req.header('x-forwarded-for') }, 'Unauthorized API request');
		return c.json({ error: 'Unauthorized' }, 401);
	};

	app.use('/send/*', authMiddleware);
	app.use('/send', authMiddleware);

	// ── Routes ──
	app.post('/send', createSendHandler(queue, redis));
	app.post('/send/postbox', createSendHandler(queue, redis, 'postbox'));
	app.post('/send/content', createSendContentHandler(queue, redis));
	app.post('/send/system', createSendHandler(queue, redis, 'system'));
	app.post('/send/decision', createRoutingDecisionHandler(redis, config));
	app.get('/send/receipt/:workAttemptId', createSendReceiptHandler(redis));
	// Liveness for the container healthcheck: answers from the HTTP loop alone.
	// /health is the operator's diagnostic and looks up DNS, probes outbound
	// SMTP and reads Redis on every call, so as a Docker probe it would time out
	// (and mark a running MTA unhealthy) whenever one of those is slow.
	app.get('/livez', (c) => c.json({ status: 'ok' }));
	app.get('/health', createHealthHandler(redis, config, queue, currentSmtpTlsCert));
	app.get('/metrics', createMetricsHandler(queue));

	// Credential management (master-key protected internally)
	app.route('/credentials', createCredentialRoutes(redis, config));

	// Organization rate limits (master-key protected internally)
	app.route('/org-limits', createOrgLimitsRoutes(redis, config));

	// Suppression list (master-key protected internally)
	app.route('/suppression', createSuppressionRoutes(redis, config));

	// DKIM key management (master-key protected internally)
	app.route('/dkim', createDkimRoutes(redis, config));

	// Per-domain outbound TLS mode overrides (master-key protected internally)
	app.route('/outbound-tls', createOutboundTlsRoutes(redis, config));

	// Pool routing rules (master-key protected internally)
	app.route('/pool-rules', createPoolRulesRoutes(redis, config));

	// Pre-flight sending-IP audit and delisting assistant (master-key protected)
	app.route('/ip-audit', createIpAuditRoutes(redis, config));

	// Blocklist resolver + Spamhaus DQS key for the admin card (master-key protected)
	app.route('/dnsbl-access', createDnsblAccessRoutes(redis, config));

	// Domain blocklist lookups for the Deliverability Center (master-key protected)
	app.route('/domain-blocklists', createDomainBlocklistRoutes(redis, config));

	// Per-(IP, provider) holds from a provider's reputation feed (master-key protected)
	app.route('/provider-holds', createProviderHoldRoutes(redis, config));

	// Outbound identity status + on-demand FCrDNS re-check (master-key protected)
	app.route('/identity', createOutboundIdentityRoutes(redis, config));

	// Inbound email routing (master-key protected internally)
	app.route('/inbound/routes', createInboundRoutes(redis, config));

	// Personal-mailbox cache (master-key protected internally)
	app.route('/mailboxes', createMailboxRoutes(redis, config));

	// Delivery logs (master-key protected internally)
	app.route('/delivery-logs', createDeliveryLogRoutes(redis, config));

	// Queue inspection (master-key protected internally)
	app.route('/queue', createQueueRoutes(queue, redis, config));

	// Dead letter queue (master-key protected internally)
	app.route('/dlq', createDlqRoutes(redis, config));

	// ISP profiles (master-key protected internally)
	app.route('/isp-profiles', createIspProfileRoutes(redis, config));

	// IP reputation dashboard (master-key protected internally)
	app.route('/ip-reputation', createIpReputationRoutes(redis, config));

	// Attachment scanning (ClamAV + file type validation) and the content
	// screening preview (master-key protected)
	app.route('/scan', createScanRoutes(config, redis));

	// Root endpoint
	app.get('/', (c) =>
		c.json({
			service: 'owlat-mta',
			version: '0.6.29', // x-release-version (kept in sync by scripts/release.ts)
			docs: 'POST /send, GET /livez, GET /health, GET /metrics, /credentials, /org-limits, /suppression, /dkim, /outbound-tls, /pool-rules, /identity, /inbound/routes, /delivery-logs, /queue, /dlq, /isp-profiles, /ip-reputation, /scan',
		})
	);

	return app;
}
