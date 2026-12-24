# @owlat/sdk-js

Official JavaScript/TypeScript SDK for the Owlat email marketing API.

## Installation

```bash
npm install @owlat/sdk-js
# or
bun add @owlat/sdk-js
# or
pnpm add @owlat/sdk-js
```

## Quick Start

```typescript
import { Owlat } from '@owlat/sdk-js';

const owlat = new Owlat({
	apiKey: 'lm_live_xxxxxxxx',
	baseUrl: 'https://rest.api.example.com',
});

// Create a contact
const contact = await owlat.contacts.create({
	email: 'user@example.com',
	firstName: 'John',
	lastName: 'Doe',
});

// Send a transactional email
await owlat.transactional.send({
	slug: 'welcome-email',
	email: 'user@example.com',
	dataVariables: {
		userName: 'John',
		activationLink: 'https://example.com/activate/abc123',
	},
});
```

`baseUrl` is your instance's API URL: the web app shows it as **Your API base URL** under **Settings → API → API quickstart**. It is the `NUXT_PUBLIC_CONVEX_SITE_URL` your operator set, `https://rest.api.<your-domain>` when the setup wizard derived it from your domain.

## Configuration

```typescript
const owlat = new Owlat({
	apiKey: 'lm_live_xxxxxxxx',
	baseUrl: 'https://rest.api.example.com', // your instance's API URL
	timeout: 30000, // Optional, request timeout in ms (default: 30000)
});
```

`baseUrl` is required. The constructor throws a `TypeError` that says where to find it when `baseUrl` is missing, blank, or not an absolute `http` or `https` URL. A path prefix is kept (`https://example.com/owlat`), a trailing slash is dropped, and a query string or fragment is refused.

### Upgrading from a key-only client

`new Owlat('lm_live_...')` and a config without `baseUrl` sent requests and your API key to `https://api.owlat.app`, which is not your instance. Both are gone: pass a config with your instance's API URL.

```typescript
// Before
const owlat = new Owlat('lm_live_xxxxxxxx');

// After
const owlat = new Owlat({
	apiKey: 'lm_live_xxxxxxxx',
	baseUrl: 'https://rest.api.example.com', // Your API base URL, from Settings → API → API quickstart
});
```

## API Reference

### Contacts

Manage contacts in your audience.

#### Create a Contact

```typescript
const contact = await owlat.contacts.create({
	email: 'user@example.com',
	firstName: 'John',
	lastName: 'Doe',
});
```

#### Get a Contact

```typescript
// By ID
const contact = await owlat.contacts.get('contact_abc123');

// By email
const contact = await owlat.contacts.get('user@example.com');
```

#### Update a Contact

```typescript
const contact = await owlat.contacts.update('user@example.com', {
	firstName: 'Jane',
});
```

#### Delete a Contact

```typescript
await owlat.contacts.delete('user@example.com');
```

#### List Contacts

```typescript
// Pagination is cursor-based: pass `limit` and an optional `search`, then
// follow `result.pagination.cursor` to page through results.
const result = await owlat.contacts.list({
	limit: 25,
	search: 'john',
});

console.log(result.data); // Array of contacts
console.log(result.pagination.totalItems);

// Fetch the next page
if (!result.pagination.isDone) {
	const next = await owlat.contacts.list({ cursor: result.pagination.cursor });
}

// …or iterate every contact automatically (follows cursors for you):
for await (const contact of owlat.contacts.listAll({ search: 'john' })) {
	console.log(contact.email);
}
```

### Transactional Emails

Send transactional emails triggered by your application.

```typescript
const result = await owlat.transactional.send({
	// Required: recipient email
	email: 'user@example.com',

	// Required: identify the template (use slug or transactionalId)
	slug: 'welcome-email',
	// or: transactionalId: 'abc123',

	// Optional: template variables
	dataVariables: {
		userName: 'John',
		orderNumber: '12345',
	},

	// Optional: select translation (falls back to contact's language, then template default)
	language: 'de',
});

console.log(result.status); // 'queued'
console.log(result.contactCreated); // true if a new contact was created

// Later: where the send stands. Every email.* webhook for it carries the same
// id as `sendId`, so an `email.failed` webhook saves you the polling.
const send = await owlat.transactional.get(result.transactionalEmailId);
console.log(send.status); // 'queued' | 'sent' | 'delivered' | 'failed' | ...
console.log(send.errorCode); // e.g. 'MTA_UNREACHABLE' once it failed

// Without the id: the sends to one address (or in one state), newest first,
// within at most the last 30 days.
const { data: sends } = await owlat.transactional.list({ email: 'user@example.com' });
console.log(sends[0]?.bounceCause, sends[0]?.errorMessage); // why a bounce bounced
```

#### Safe retries with an idempotency key

Pass an `idempotencyKey` (to `transactional.send` or `events.send`) and the
server applies the request at most once per key for 24 hours, answering a
repeat with the first response. The SDK then also retries the send after a
`5xx`, network error or timeout; without a key a send is never replayed, since a
retry could duplicate it. Reusing a key for a different request throws a
`ConflictError` (409). A retry whose contact was deleted after the first attempt throws one too, since its response is no longer kept. Needs an Owlat server released after 0.6.16.

```typescript
await owlat.transactional.send(
	{ email: 'user@example.com', slug: 'order-confirmation' },
	{ idempotencyKey: `order-${orderId}-confirmation` }
);
```

#### Dry run

`transactional.dryRun` takes the same parameters as `send` and sends nothing.
It calls `POST /api/v1/transactional/dry-run` and answers with the subject, HTML
and text a send would deliver, whether the send would be queued (`wouldQueue`),
and the error it would be refused with (`refusal`). Nothing is stored or counted
against a limit. With the `templates:read` scope as well, it composes a draft
too. A server older than the dry run has no such route: it answers `404`, sends
nothing, and the SDK throws a `NotFoundError` saying the instance does not
support dry runs.

```typescript
const preview = await owlat.transactional.dryRun({
	email: 'user@example.com',
	slug: 'order-confirmation',
	dataVariables: { orderNumber: 'A-1001' },
});
if (!preview.wouldQueue) console.warn(preview.refusal?.message);
```

### Events

Send events to trigger automations.

```typescript
const result = await owlat.events.send({
	email: 'user@example.com',
	eventName: 'purchase_completed',
	eventProperties: {
		orderId: 'order_123',
		amount: 99.99,
		productName: 'Premium Plan',
	},
	// Create contact if they don't exist
	createContactIfNotExists: true,
});

console.log(`Triggered ${result.triggeredAutomations} automations`);
```

### Topics

List topics and manage topic memberships.

#### List Topics

Needs the `topics:read` scope. Each topic's `id` is the `topicId` the calls
below take.

```typescript
const { data: topics, pagination } = await owlat.topics.list({ limit: 25 });
console.log(topics.map((topic) => `${topic.id} ${topic.name}`));
```

#### Add Contact to Topic

```typescript
// By email
const result = await owlat.topics.addContact({
	topicId: 'topic_abc123',
	email: 'user@example.com',
});

// By contact ID
const result = await owlat.topics.addContact({
	topicId: 'topic_abc123',
	contactId: 'contact_xyz789',
});

// Check if confirmation is pending
if (result.doiStatus === 'pending') {
	console.log('Confirmation email sent to subscriber');
}
```

#### Remove Contact from Topic

```typescript
const result = await owlat.topics.removeContact({
	topicId: 'topic_abc123',
	emailOrId: 'user@example.com', // or contact ID
});

if (result.removed) {
	console.log('Contact removed from topic');
}
```

### Status

Whether the instance can send and, if not, why and what fixes it. Needs the
`status:read` scope.

```typescript
const status = await owlat.status.get();
console.log(status.level); // 'ok' | 'warn' | 'error'
console.log(status.reasonCode); // e.g. 'domain_failed'
console.log(status.fix?.route); // the page in the web app that fixes it
console.log(status.sendingHold); // set while marketing mail or all mail is stopped, see its scope
```

### Domains

Every sending domain with its verification state and the DNS records it needs.
Needs the `status:read` scope.

```typescript
for (const domain of await owlat.domains.list()) {
	const outstanding = domain.records.filter((record) => record.state !== 'found');
	console.log(domain.domain, domain.status, outstanding);
}
```

After publishing records, ask for a fresh check and poll the list until it has
run. This needs the `domains:verify` scope; one check per domain per minute.

```typescript
const { requestedAt } = await owlat.domains.verify('news.example.com');
```

### Templates

Transactional emails and saved blocks: read, write and publish. Reads need the
`templates:read` scope, writes `templates:write`, and publishing or changing a
published email `templates:publish`. A read is the export, and `upsert` takes it
back unchanged.

```typescript
const email = await owlat.transactionalEmails.get('order-confirmation');
const { issues } = await owlat.transactionalEmails.upsert(
	'order-confirmation',
	{ ...email, subject: 'Your order is confirmed' },
	{ ifRevision: email.revision, whilePublished: true }
);
await owlat.transactionalEmails.publish('order-confirmation');
const { data: savedBlocks } = await owlat.savedBlocks.list();
```

`editBlocks` changes single blocks without sending the rest. The operations run
in order, all of them or none: `update`, `replace`, `insert`,
`insert_saved_block`, `move`, `remove` and `detach`. A saved block goes in
linked, so it follows later changes, unless you pass `linked: false`.

```typescript
await owlat.transactionalEmails.editBlocks(
	'order-confirmation',
	[
		{ op: 'update', blockId: 'intro', content: { html: '<p>Thank you!</p>' } },
		{ op: 'insert_saved_block', savedBlockId: savedBlocks[0].id, position: { after: 'intro' } },
	],
	{ ifRevision: email.revision }
);
```

`owlat.templates` holds the marketing templates campaigns and automations send,
with the same calls by ID: `list`, `get`, `create`, `update`, `editBlocks`,
`publish`, `unpublish` and `delete`. `createPreviewLink` on either resource
returns a public page for someone without an account.

`render.email` renders blocks the way this instance stores them, without
storing anything: the HTML, the text body, the issues a write would report and
a health score. With `dataVariables` it composes the email as a send would.
Needs `templates:read`.

```typescript
const { html, issues, sendRefusal } = await owlat.render.email({
	subject: 'Your order {{orderNumber}}',
	blocks: email.blocks,
	dataVariables: { orderNumber: 'A-1001' },
});
```

### Campaigns and media

`owlat.campaigns` drafts campaigns (`campaigns:read`, `campaigns:write`). It
changes and deletes drafts only, and cannot schedule or send: a person does that
in the app. `owlat.media` uploads images for image blocks (`media:read`,
`media:write`).

```typescript
const image = await owlat.media.upload({
	filename: 'spring.png',
	contentType: 'image/png',
	contentBase64: bytes.toString('base64'),
});
const campaign = await owlat.campaigns.create({
	name: 'Spring launch',
	templateId: template.id,
	audience: { kind: 'topic', topicId: 'topic_123' },
});
```

### Brand kit

The colours, fonts, button style and footer every email starts from. Reading
needs the `brand-kit:read` scope, changing it `brand-kit:write`. `update` sends
only the fields you pass; the rest keep their stored value, and it returns the
whole kit. A font is one of the CSS font stacks the brand kit page offers,
spelled exactly (the OpenAPI document lists them). The logos cannot be changed
through the API.

```typescript
const kit = await owlat.brandKit.get();
await owlat.brandKit.update({
	headingFontFamily: "'Montserrat', Arial, sans-serif",
	footerCompanyName: 'Example Shop GmbH',
	footerAddress: '1 Example Street\n12345 Example City',
});
```

## Error Handling

The SDK throws typed errors that you can catch and handle appropriately:

```typescript
import {
	Owlat,
	OwlatError,
	AuthenticationError,
	RateLimitError,
	NotFoundError,
	ValidationError,
	ConflictError,
	ForbiddenError,
	InvalidStateError,
	LimitReachedError,
	UnexpectedResponseError,
} from '@owlat/sdk-js';

try {
	await owlat.contacts.create({ email: 'invalid-email' });
} catch (error) {
	if (error instanceof ValidationError) {
		console.error('Validation failed:', error.message);
		console.error('Error code:', error.code);
	} else if (error instanceof InvalidStateError) {
		// 422 — e.g. unverified sending domain, blocked recipient, unpublished template.
		// This is the dominant transactional failure mode.
		console.error('Cannot send yet:', error.message);
	} else if (error instanceof ForbiddenError) {
		// 403 — suspended / abuse-blocked account.
		console.error('Not permitted:', error.message);
		// While sending is suspended: whether it lifts by itself, and on what condition.
		if (error.abuseBlocked) console.error('Lifts:', error.abuseBlocked.lift?.mode);
	} else if (error instanceof ConflictError) {
		console.error('Contact already exists');
	} else if (error instanceof AuthenticationError) {
		console.error('Invalid API key');
	} else if (error instanceof LimitReachedError) {
		console.error('Plan limit reached:', error.message);
	} else if (error instanceof RateLimitError) {
		console.error(`Rate limited. Retry after ${error.retryAfter} seconds`);
	} else if (error instanceof NotFoundError) {
		console.error('Resource not found');
	} else if (error instanceof UnexpectedResponseError) {
		// The answer did not come from the Owlat API: check baseUrl.
		console.error('Not an Owlat API:', error.url, error.statusCode, error.bodyExcerpt);
	} else if (error instanceof OwlatError) {
		console.error('API error:', error.message);
		console.error('Status code:', error.statusCode);
	}
}
```

### Error classes

| Error class               | HTTP status | When                                                                                                                                                                            |
| ------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthenticationError`     | 401         | Invalid or missing API key                                                                                                                                                      |
| `LimitReachedError`       | 402         | Plan or quota limit reached                                                                                                                                                     |
| `ForbiddenError`          | 403         | Authenticated but not permitted (suspended / abuse-blocked)                                                                                                                     |
| `NotFoundError`           | 404         | Resource does not exist                                                                                                                                                         |
| `ConflictError`           | 409         | Duplicate resource (e.g. existing email)                                                                                                                                        |
| `InvalidStateError`       | 422         | Resource state blocks the operation (unverified domain, blocked recipient, unpublished template)                                                                                |
| `RateLimitError`          | 429         | Too many requests, or a transactional send limit reached                                                                                                                        |
| `ValidationError`         | 400         | Request body fails validation                                                                                                                                                   |
| `UnexpectedResponseError` | any         | The response is not the Owlat API's: usually a wrong `baseUrl`, or a proxy answering for the instance. Carries `url` (without the query string), `statusCode` and `bodyExcerpt` |

### Error Properties

All errors extend `OwlatError` and include:

- `message` - Human-readable error message
- `code` - Error category from the API (e.g., 'invalid_input', 'not_found')
- `statusCode` - HTTP status code
- `rateLimit` - Rate limit info (if available)
- `data` - The error's specifics, such as `field` on a `400`
- `reason` - The refusal code from `data.reason` (e.g., 'domain_unverified'), typed as `ApiErrorReason`; branch on it rather than on the message

`RateLimitError` also includes:

- `retryAfter` - Seconds to wait before retrying

## Rate Limiting

The API enforces rate limits (10 requests per second per API key), and transactional sends have per-recipient and daily limits. The SDK retries a `429` after the wait it names, as set out below, when that is 30 seconds or less. A longer wait is thrown at once as a `RateLimitError`, so a request handler is not held up by a sleep that cannot outlast the limit; `retryAfter` says when to try again and `data.reason` which limit was hit.

When a `429` carries both `data.retryAfter` in its error body and a
`Retry-After` header, the body wins: it comes from the instance and goes with
the `data.reason` it names, while the header may come from a proxy in front.
A body value is any positive number of seconds, rounded up; a header value
counts only as a positive whole number of seconds, so an HTTP date, a negative
or a decimal header is ignored and the SDK backs off as for a `5xx`. A wait too
large for a 32-bit integer is capped at 2147483647. `retryAfter` on the error is
the wait the SDK went by, or `1` when the response named none it could read.
The Java SDK applies the same rule.

That wait can be hours (a daily limit resets at midnight), so don't sleep for it
unbounded. Wait out a short one, and hand a long one to a job queue:

```typescript
try {
	// Many rapid requests...
} catch (error) {
	if (error instanceof RateLimitError) {
		console.log(`Rate limit: ${error.rateLimit?.limit} req/s`);
		console.log(`Remaining: ${error.rateLimit?.remaining}`);
		console.log(`Retry after: ${error.retryAfter}s`);

		if (error.retryAfter <= 60) {
			await sleep(error.retryAfter * 1000);
			// ...and retry once
		} else {
			// A send limit that resets in minutes or hours: schedule the job instead.
			await queue.add(job, { delay: error.retryAfter * 1000 });
		}
	}
}
```

## TypeScript Support

This SDK is written in TypeScript and includes full type definitions:

```typescript
import type {
	Contact,
	CreateContactParams,
	SendTransactionalParams,
	SendEventParams,
	PaginatedResponse,
} from '@owlat/sdk-js';
```

## Requirements

- Node.js 18 or later (uses native `fetch`)
- ES2022+ compatible runtime

## License

Apache 2.0
