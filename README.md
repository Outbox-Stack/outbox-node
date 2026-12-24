# @getoutbox/sdk

Outbox Stack SDK for server-side transactional email and WhatsApp. Node.js 20.3+, ESM and CommonJS, zero runtime dependencies.

```sh
npm install @getoutbox/sdk
```

Before sending: create an account, enable managed sending (or connect a provider), verify your sender domain, then create an API key in **Developers**. Store it in your backend's secret manager as `OUTBOX_API_KEY`.

## Send

```ts
import { Outbox, OutboxApiError, OutboxConnectionError } from '@getoutbox/sdk';

const outbox = new Outbox(); // reads OUTBOX_API_KEY; base URL defaults to https://outboxstack.app

const { id } = await outbox.send({
  from: 'accounts@your-verified-domain.com',
  fromName: 'Your app',
  to: 'ada@example.com',
  toName: 'Ada Obi',
  replyTo: 'support@your-verified-domain.com',
  subject: 'Reset your password',
  text: `Reset your password: ${resetUrl}`,
}, { idempotencyKey: `password-reset:${resetRequestId}` });
```

CommonJS: `const { Outbox } = require('@getoutbox/sdk');`

| Field | |
|---|---|
| `to`, `from` | Required. `from` must be on a verified domain. `to` may be a list. |
| `cc`, `bcc` | One address or a list. Bcc addresses never appear in headers. |
| `toName`, `fromName` | Display names. Or write addresses as `Ada Obi <ada@example.com>`. |
| `replyTo` | Where replies go, e.g. a support inbox. |
| `subject` + `html` and/or `text` | Message content. A text part is generated from `html` when omitted. |
| `template` + `data` | Template id or slug, in place of subject and body. Missing variables return 422. |

Content is either `subject` with `html` and/or `text`, or a `template`. The types reject anything else at compile time: no content, a subject without a body, or `template` together with `subject`, `html` or `text` (the template would silently replace them).
| `attachments` | Up to 10 files, 10 MB in total. `content` is a base64 string or bytes. Set `contentId` to embed an image as `cid:…`. |
| `headers` | Up to 20 custom headers, e.g. `X-Entity-Ref`. |
| `metadata` | Up to 10 strings of your own (order id, user id), returned by `getMessage()` and in webhooks. |

`send()` resolves when the message is **queued**, not delivered. Track it with `getMessage()` or signed webhooks.

Every address in `to`, `cc` and `bcc` (at most 50) becomes its own message with its own id, status and bounce tracking, and counts as one email for billing. `result.id` is the first recipient's; `result.recipients` lists them all. Each copy shows the full To and Cc lines. Multiple recipients need managed sending, SES or SMTP; a Cloudflare or ZeptoMail route returns `unsupported_by_provider`.

```ts
import { readFile } from 'node:fs/promises';

await outbox.send({
  from: 'billing@your-verified-domain.com',
  to: 'Ada Obi <ada@example.com>',
  bcc: 'archive@your-verified-domain.com',
  subject: 'Your invoice',
  html: '<p>Invoice attached.</p>',
  attachments: [{ filename: 'invoice.pdf', content: await readFile('invoice.pdf') }],
  metadata: { invoice_id: 'inv_123' },
});
```

## Batch, status and history

```ts
const batch = await outbox.sendBatch(users.map((u) => ({
  from: 'news@your-verified-domain.com', to: u.email, toName: u.name,
  template: 'weekly-digest', data: { name: u.name },
  idempotencyKey: `digest:2026-41:${u.id}`,
})));
for (const r of batch.results) if ('error' in r) console.warn(r.index, r.error);

const message = await outbox.getMessage(id);            // status, attempts, last_error, events, …
if (message.problem) console.log(message.problem.title, message.problem.action); // why it didn't arrive
const recent = await outbox.listMessages({ status: 'bounced', stream: 'marketing', limit: 100 }); // newest 100

for await (const m of outbox.iterateMessages({ status: 'bounced', to: '@example.com' })) {
  console.log(m.id, m.to_email, m.created_at);           // every match, a page at a time
}
```

`sendBatch` takes 1–100 messages. Items succeed or fail independently, so the call resolves even when some items fail.

`listMessages` returns one page (up to 200). `iterateMessages` follows the cursor for you; to page by hand, call `listMessagesPage()` and pass its `next` back as `after` until it is `null`.

## Cancel a message

```ts
try {
  await outbox.cancelMessage(id);
} catch (e) {
  if (e instanceof OutboxApiError && e.code === 'not_cancellable') { /* already sending or finished */ }
  else throw e;
}
```

Only a **queued** message can be cancelled; once a worker has started sending it, the API returns `not_cancellable` (409). Each recipient of a multi-recipient send has its own id. Cancelling twice succeeds, so retries are safe. Managed-sending usage for a cancelled message is refunded.

## Suppressions

Suppressed addresses are never sent to. Bounces, complaints and unsubscribes are added automatically, and so are addresses that Amazon's pre-send check judged very unlikely to exist (reason `unverified`). You can add your own.

```ts
await outbox.addSuppression('ada@example.com');        // reason 'manual'
for await (const s of outbox.iterateSuppressions()) console.log(s.email, s.reason);
await outbox.removeSuppression('ada@example.com');     // manual and unverified suppressions only
```

Suppression calls need a **full-access** API key; sending keys get `forbidden`. Removing an `unverified` suppression also skips Amazon's check for that address from then on. Removing a bounce, complaint or unsubscribe returns `conflict`, because those protect your sender reputation and the recipient's choice. `removeSuppression` is not retried automatically: a retry after a lost response would report `not_found` for an address that was removed.

## WhatsApp

`outbox.whatsapp` sends WhatsApp messages from numbers connected to your workspace. It uses the same API key, retries and errors as email. Test keys and domain-restricted keys get `forbidden`.

Phone numbers are in international format, digits only: `2348035550101`. When you have more than one connected number, pass `phoneNumberId` to choose one. Without it, a call with several numbers fails with `invalid_request`.

### Send a template

A template message is the only way to start a conversation. The template must be approved by Meta. Set `optInConfirmed: true` to confirm the person agreed to get WhatsApp messages from this business.

```ts
const { id, providerId } = await outbox.whatsapp.sendTemplate({
  to: '2348035550101',
  templateName: 'fee_reminder',
  language: 'en',
  parameters: ['Ngozi', 'Tobi', '₦45,000', 'Friday 19 December'],
  optInConfirmed: true,
  phoneNumberId: '1490469050811758',
}, { idempotencyKey: `fee-reminder:${invoiceId}` });
```

The idempotency key works like email `send()`: 8–128 characters, generated when you leave it out, and a retry with the same key never sends twice. `providerId` is Meta's message id. It is absent when the key matched an earlier send. If the person replied STOP to that number, the send fails with `recipient_opted_out` (403) until they reply START.

### Reply with buttons

Free text, buttons and lists work only within 24 hours of the person's last message to that number. Use a template after that.

```ts
await outbox.whatsapp.sendReply({
  to: event.data.from,
  replyTo: event.data.message_id,
  phoneNumberId: event.data.phone_number_id,
  text: 'Which session do you want?',
  buttons: [{ id: 'am', title: 'Morning' }, { id: 'pm', title: 'Evening' }],
}, { idempotencyKey: `reply:${event.data.message_id}` });
```

Send up to 3 `buttons` or one `list` (`{ buttonText, sections: [{ title, rows: [{ id, title }] }] }`), not both. When the person taps one, you get a `whatsapp.message.received` webhook with `interactive_id` set to its `id`.

### Connect a customer's number

If you run a platform with many businesses, give each business an onboarding link. They connect their own number with their own Meta account.

```ts
const link = await outbox.whatsapp.createOnboardingLink({
  externalRef: business.id,              // your own id; it comes back on webhooks
  label: business.name,
  redirectUrl: 'https://yourapp.com/whatsapp/connected',
});
// Send link.url to the business. It expires at link.expiresAt (default 60 minutes).
```

When they finish, you get a `whatsapp.connection.created` webhook:

```ts
const event = await verifyWebhook(req.body, req.headers, process.env.OUTBOX_WEBHOOK_SECRET!);
switch (event.type) {
  case 'whatsapp.connection.created':
    await saveNumber(event.data.external_ref, event.data.phone_number_id, event.data.display_phone_number);
    break;
  case 'whatsapp.message.received':
    await handleMessage(event.data.external_ref, event.data.from, event.data.text);
    break;
  case 'whatsapp.message.status':
    await updateStatus(event.data.message_id, event.data.status); // message_id is the send's providerId
    break;
}
```

`listConnections()` and `getConnection({ phoneNumberId })` show what is connected. `disconnect(phoneNumberId)` removes a number. It is not retried automatically. `connect()` saves a number with a Meta system-user token you already hold; most platforms should use onboarding links instead.

### Templates

```ts
for await (const t of outbox.whatsapp.iterateTemplates({ phoneNumberId })) {
  console.log(t.name, t.language, t.status); // only APPROVED templates can be sent
}

await outbox.whatsapp.createTemplate({
  name: 'match_day',
  language: 'en',
  category: 'UTILITY',
  body: 'Hi {{1}}, kick-off is at {{2}}.',
  examples: ['Ngozi', '10:00'],
}, { phoneNumberId });
```

`createTemplate()` submits the template to Meta for review and returns Meta's answer, usually `{ id, status: 'PENDING', category }`. It is not retried automatically, because a retry could create it twice. `listMessages({ phoneNumberId })` returns recent outbound messages with their delivery status.

## Retries and idempotency

Timeouts, network errors, 429, 5xx and 2xx responses with an unreadable body are retried up to `maxRetries` times (default 2), using `Retry-After` (seconds or an HTTP date) when the API sends it and jittered exponential backoff otherwise. 4xx errors are never retried.

A retry never sends twice. `send()` always carries an idempotency key and generates one when you don't pass one. Pass your own key, derived from the event that triggered the email, to stay safe across process restarts and job re-runs as well. `sendBatch` retries only when **every** item has an `idempotencyKey`.

## Errors

Every error the client throws is an `OutboxError`, except your own `signal` aborting, which rethrows its reason.

```ts
try {
  await outbox.send(message);
} catch (e) {
  if (e instanceof OutboxConnectionError) {
    // e.code is 'timeout' or 'connection_error'. The message may have been accepted:
    // retry with e.idempotencyKey and it will not be sent twice.
  } else if (e instanceof OutboxApiError) {
    if (e.code === 'domain_not_verified') { /* prompt to finish DNS setup */ }
    console.error(e.status, e.code, e.message, e.requestId, e.retryAfterMs); // quote requestId to support
  } else throw e;
}
```

`e.idempotencyKey` is set on every error from `send()`, `whatsapp.sendTemplate()` and `whatsapp.sendReply()`, including the generated key when you didn't pass one; it is `null` for other calls. Branch on `e.code`; the message text may change. Common codes:

| Code | Status | Meaning |
|---|---|---|
| `invalid_request`, `invalid_address`, `invalid_attachment`, `invalid_header`, `too_many_recipients` | 400 | Fix the request. |
| `unauthorized` / `forbidden`, `sender_domain_not_allowed` | 401 / 403 | Bad key, or a sending key used outside its scope or domain. |
| `recipient_opted_out` | 403 | The person replied STOP to that WhatsApp number. Don't retry until they reply START. |
| `quota_exceeded` | 402 | Monthly allowance and credits used up. |
| `template_not_found`, `not_found` | 404 | No template, message or suppression with that id. |
| `not_cancellable`, `conflict` | 409 | The message is already sending or finished; the suppression can't be removed. |
| `domain_not_verified`, `sending_not_configured`, `missing_template_data`, `unsupported_by_provider` | 422 | Fix your setup or data. |
| `rate_limited`, `sandbox_limit_reached` | 429 | Retried automatically. |
| `invalid_response` | 2xx | The API answered but the body could not be read, even after retries. A send was probably accepted; retry with `e.idempotencyKey` to confirm. |

The full list is in the [OpenAPI spec](https://outboxstack.app/openapi.json).

## Webhooks

Verify every webhook before trusting it. Pass the **raw** request body, not re-serialised JSON:

```ts
import { verifyWebhook, WebhookVerificationError } from '@getoutbox/sdk';

app.post('/hooks/outbox', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const event = await verifyWebhook(req.body, req.headers, process.env.OUTBOX_WEBHOOK_SECRET!);
    // message.bounced is final (hard bounce). message.deferred is a soft bounce or delay: don't give up on the address.
    // message.suppressed was never sent; data.reason and data.description say why.
    if (event.type === 'message.bounced') await markUndeliverable(event.data.to, event.data.metadata);
    res.sendStatus(200);
  } catch (e) {
    if (e instanceof WebhookVerificationError) return res.sendStatus(400);
    throw e;
  }
});
```

Signatures follow Standard Webhooks; timestamps older than 5 minutes are rejected.

### Incoming email

`email.received` carries the mail that arrived on your receiving hostname. Give each conversation its own reply address (such as `r-abc123@reply.example.com`) and read the token back from `to`:

```ts
// An event holds up to 256 KB each of text and HTML, more than the 100 KB Express accepts by default.
app.post('/hooks/inbound', express.raw({ type: 'application/json', limit: '5mb' }), async (req, res) => {
  try {
    const event = await verifyWebhook(req.body, req.headers, process.env.OUTBOX_WEBHOOK_SECRET!);
    // Never answer an auto-reply or a bounce, or two systems can mail each other forever.
    if (event.type === 'email.received' && !event.data.auto_reply.detected) {
      const token = event.data.to[0]?.split('@')[0];
      await saveReply(token, event.data.from.address, event.data.text);
    }
    res.sendStatus(200);
  } catch (e) {
    if (e instanceof WebhookVerificationError) return res.sendStatus(400);
    throw e;
  }
});
```

Anyone can write to your hostname, so check that the token exists. `data.html` is exactly what the sender wrote: sanitize it before you show it.

## Options

```ts
new Outbox({
  apiKey: '…',          // default: process.env.OUTBOX_API_KEY
  baseUrl: '…',         // default: process.env.OUTBOX_BASE_URL, then https://outboxstack.app
  timeoutMs: 10_000,    // per attempt
  maxRetries: 2,
  fetch: customFetch,
});
```

Every method also accepts `{ signal }` (an `AbortSignal`) to cancel the request and any pending retries.

Use a **sending** API key (the dashboard default) in apps that only send: it can't change your workspace, and can be locked to one sender domain. Keep API keys on the server. Never ship them in browser or mobile bundles. Escape untrusted values before putting them in `html`.

## Development and releases

```sh
npm ci
npm test
npm pack --dry-run
```

Source: `src/index.ts`. Build outputs ESM, CommonJS, declarations and source maps to `dist/`. To release, bump `version` in `package.json` and push to main: `.github/workflows/publish.yml` publishes any version npm does not have yet, using npm trusted publishing.
