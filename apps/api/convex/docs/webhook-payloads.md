# Webhook Payload Contract

**Status: FROZEN as of payloadVersion 1.**

Any change to a payload shape below — renaming a field, changing a type, dropping a field, or changing what a field means — is a breaking change for customer-side receivers and requires bumping `CURRENT_WEBHOOK_PAYLOAD_VERSION` in `lib/constants.ts`. Adding a field to `data` is additive and needs no bump: receivers are told to ignore fields they do not know, and the public docs say so.

Existing rows in `webhookDeliveryLogs` carry a `payloadVersion` field; readers must branch on it when re-rendering historical events.

## Envelope

Every webhook payload is wrapped in this envelope:

```json
{
  "event": "<event-name>",
  "timestamp": "<ISO-8601 UTC>",
  "data": { /* event-specific, see below */ }
}
```

The HTTP request body is the JSON-stringified envelope. Both HMAC signatures are computed over that exact string.

Headers sent with every webhook delivery:
- `X-Owlat-Signature` — `t=<timestamp>,v1=<hex>`, where `v1` is HMAC-SHA256 over `${t}.${X-Webhook-Delivery-Id}.${body}` (built in `webhooks/outboundSignature.ts`)
- `X-Signature` — deprecated, removed after the next release: HMAC-SHA256 over the body alone, hex-encoded
- `X-Timestamp` — Unix seconds when the delivery was attempted; the same value as `t`
- `X-Webhook-Id` — Convex ID of the webhook subscription
- `X-Webhook-Delivery-Id` — ID of this delivery (its delivery-log row); identical on every retry, so receivers can deduplicate redeliveries
- `X-Webhook-Attempt` — attempt number of this request, starting at 1
- `User-Agent` — `Owlat-Webhooks/1.0`
- `Content-Type` — `application/json`

## `data` shape constraints

`data` is currently a flat map of primitive values: `string | number | boolean | null`. Nested arrays or objects MUST be JSON-encoded as a string field (see `topic.unsubscribed.listsRemoved` for an example). A future payload version may relax this to allow nested structures.

## Per-event payloads

### Send identity on every `email.*` event

Every `email.*` event carries `sendId`, `campaignId` and `templateId`, always present and `null` when they do not apply (`webhooks/events/sendIdentity.ts`, filled by `sendIdentityOf` in `delivery/sendLifecycle/lookups.ts`).

- `sendId` is set only for a `transactionalSends` row of `kind: 'transactional'`: the id `POST /api/v1/transactional` answered with and `GET /api/v1/transactional/{sendId}` reads. Campaign, automation, inbox and preview sends carry `null`; their row ids have no public route and are not handed out.
- `campaignId` is set for campaign sends.
- `templateId` is set for transactional API sends.

### `email.sent`
Fired when a campaign or transactional email is dispatched to the provider. `transactionalEmailId` is the TEMPLATE id (equal to `templateId`), not the send id the send API returns under the same name. It keeps its meaning for receivers that read it; new receivers match on `sendId`.
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "transactionalEmailId": "<Convex Id<'transactionalEmails'> | null>",
  "timestamp": "<ISO-8601>"
}
```

### `email.delivered`
Fired when the receiving MTA accepts delivery.
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "timestamp": "<ISO-8601>"
}
```

### `email.opened`
Fired on first open (tracked via 1x1 pixel beacon). Automated pixel fetches (Apple MPP, security scanners) do not fire it; see `delivery/automatedOpens.ts`.
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "timestamp": "<ISO-8601>"
}
```

### `email.clicked`
Fired on each link click (via tracked URL redirect). Links followed by security gateways and link scanners do not fire it; see `delivery/automatedClicks.ts`.
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "url": "https://www.example.com/landing",
  "timestamp": "<ISO-8601>"
}
```

### `email.bounced`
Fired on hard or soft bounce reported by the provider. `cause` is `sender` when nothing shows the address is at fault: the receiver refused our sending identity (an X.7.x policy refusal, IP or domain reputation, authentication), or a relay reported the bounce without naming the recipient or reporting the address failed (`relayBounceCause` in `@owlat/shared/bounceCause`). The address is then not blocklisted (`recipientAtFault` in `delivery/sendLifecycle/feedbackReducers.ts`), and a receiver must not suppress it either. Every other bounce is `recipient`.
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "bounceType": "hard" | "soft",
  "cause": "recipient" | "sender",
  "message": "<provider-supplied reason or ''>",
  "timestamp": "<ISO-8601>"
}
```

### `email.complained`
Fired when the recipient marks the email as spam (feedback loop from provider).
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "timestamp": "<ISO-8601>"
}
```

### `email.failed`
Fired once when a send reaches the terminal `failed` state (`reduceFailed` in `delivery/sendLifecycle/reducers.ts`). Never for a bounce, never for a send that is held or retried, never twice: a repeated failure is a duplicate transition and emits nothing. Never for a campaign or automation send that was skipped at dispatch because its recipient is suppressed, unsubscribed or deleted (`RECIPIENT_SUPPRESSED`, `RECIPIENT_UNSUBSCRIBED`, `CONTACT_DELETED`): that is not a delivery failure. The send row still records `failed` with its code and the campaign report still counts it as failed. A send accepted by the transactional API (`sendId` set) does fire it for those codes, since its caller was answered `202`. `errorCode` is the code stored on the send row; `message` is its `errorMessage`. Webhooks subscribe to it explicitly, like every event: an existing webhook does not receive it until its event list includes it.
```json
{
  "email": "recipient@example.com",
  "sendId": "<id the send API returned | null>",
  "campaignId": "<Convex Id<'campaigns'> | null>",
  "templateId": "<Convex Id<'transactionalEmails'> | null>",
  "errorCode": "MTA_UNREACHABLE",
  "message": "<human-readable reason>",
  "timestamp": "<ISO-8601>"
}
```

### `contact.created`
Fired when a new contact is added via API, form, or import.
```json
{
  "contactId": "<Convex Id<'contacts'>>",
  "email": "person@example.com",
  "source": "api" | "import" | "form" | "transactional" | "inbound",
  "timestamp": "<ISO-8601>"
}
```

### `topic.unsubscribed`
Fired when a contact unsubscribes from one or more topics.
```json
{
  "contactId": "<Convex Id<'contacts'>>",
  "email": "person@example.com",
  "unsubscribedAt": "<epoch ms>",
  "listsRemoved": "[{\"topicId\":\"...\",\"topicName\":\"...\"}]"
}
```

`listsRemoved` is a JSON-encoded string (current shape constraint requires flat primitives). Receivers must `JSON.parse` it to access the array.

### `deliverability.alert_raised`

Fired when a deliverability check that had passed regresses and Owlat raises an alert, at the same moment as the alert email. It does not travel through the mail server, so it arrives when the alert is about that server. Also sent with `isTest: true` by "Send test alert" on the Deliverability Center.

```json
{
  "alertId": "<Convex Id<'deliverabilityRegressionAlerts'>> | \"test\"",
  "checkId": "deployment.port25",
  "check": "Outbound SMTP port 25",
  "severity": "blocking" | "reputation" | "recommended",
  "scope": "deployment" | "domain",
  "domain": "mail.example.com" | null,
  "message": "<English diagnostic>",
  "nextAction": "<English fix sentence>",
  "observedAt": "<ISO-8601>",
  "emailMayNotArrive": true,
  "isTest": false
}
```

`nextAction` is the check's fix sentence from `DELIVERABILITY_NEXT_ACTIONS` in `@owlat/shared`, the one the Deliverability Center shows; a test alert carries a fixed sentence. `emailMayNotArrive` is true when the alert is about the server its own email leaves through (a blocking server check while system mail uses the built-in MTA).

Also fired once when sending on the instance stops (`delivery/sendingHoldAlerts.ts`, called by the Abuse status module on a transition that flips sending between allowed and stopped, moves a stop between suspended and banned, or moves a suspension between marketing mail and all mail). It is not a `deliverabilityRegressionAlerts` row and its `alertId` is `sending_hold:<epoch ms sending stopped>`. These fields appear on this alert only:

```json
{
  "alertId": "sending_hold:<epoch ms>",
  "checkId": "deployment.sending_hold",
  "check": "Marketing sending suspended" | "Sending suspended" | "Sending banned",
  "severity": "blocking",
  "scope": "deployment",
  "domain": null,
  "message": "<the reason stored with the status>",
  "nextAction": "<how it lifts, from sendingHoldLiftSentence, and who acts>",
  "observedAt": "<ISO-8601>",
  "emailMayNotArrive": true,
  "isTest": false,
  "holdStatus": "suspended" | "banned",
  "holdScope": "marketing" | "all",
  "previousHoldStatus": "suspended" | "banned", // only on a raise that changed the status or the scope
  "lift": "<JSON text of SendingHoldLift>"
}
```

`lift` is `publicSendingHoldLift` (`delivery/sendingHoldLift.ts`), the object `GET /api/v1/status` and the transactional 403 return, JSON-encoded because `data` is flat. `emailMayNotArrive` is true while system mail uses the built-in MTA. Suspended to banned (or back), and a suspension moving between marketing mail and all mail, raise it again with the same `alertId`, the new `holdStatus` and `holdScope`, and `previousHoldStatus` (the status before, equal to `holdStatus` when the scope changed); one resolve closes it when sending resumes. A new reason under the same status and scope, and a warning, raise nothing.

### `deliverability.alert_resolved`

Fired once when an alert announced by `deliverability.alert_raised` closes. `alertId` matches the raise.

```json
{
  "alertId": "<Convex Id<'deliverabilityRegressionAlerts'>>",
  "checkId": "deployment.port25",
  "check": "Outbound SMTP port 25",
  "scope": "deployment" | "domain",
  "domain": "mail.example.com" | null,
  "resolvedAt": "<ISO-8601>",
  "resolution": "manual" | "automatic"
}
```

`manual`: an admin resolved it. `automatic`: the check passed again, or Owlat closed it (IPv6 turned off, retention). For `deployment.sending_hold` it fires when sending resumes: `automatic` when the reputation check lifted the suspension, `manual` when a platform admin did.

Both are typed in `@owlat/public-contract` (`DeliverabilityAlertRaisedWebhook`, `DeliverabilityAlertResolvedWebhook`).

### `test`
Sent by `sendTestWebhook` mutation to validate a receiver endpoint.
```json
{
  "message": "This is a test webhook from Owlat",
  "webhookId": "<Convex Id<'webhooks'>>",
  "webhookName": "<user-set label>"
}
```

## Versioning

When this contract changes:
1. Bump `CURRENT_WEBHOOK_PAYLOAD_VERSION` in `lib/constants.ts`.
2. Append a new section here documenting the v2 shapes alongside v1.
3. Decide a deprecation strategy: dual-emit, version-pinned subscriptions, or hard cutover.
4. Update SDK docs.

Adding a new event type is NOT a breaking change as long as existing subscribers don't filter strictly. Subscriptions list their events explicitly (`enqueueFanoutDeliveries` matches on `webhooks.events`), so a new event reaches no existing webhook until someone ticks it. New events require:
1. A module under `webhooks/events/<name>/` and its entry in `webhooks/events/registry.ts`.
2. The literal in both validators in `webhooks/events.ts` (the schema's `webhooks.events` and `webhookDeliveryLogs.event` read them).
3. The event in the web app's list (`apps/web/app/composables/useWebhookForm.ts`) with en and de copy, and its delivery-log label.
4. Its `data` shape documented in this file and in `apps/docs/content/{en,de}/2.api/12.webhook-payloads.md`.
