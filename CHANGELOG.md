# Changelog

## 0.8.0

- `WebhookEventType` includes `email.received` (mail arrived on one of your receiving hostnames). Narrowing `WebhookEvent` on it gives `EmailReceivedData`. New exported types `EmailReceivedData` and `EmailVerdict`.
- If you `switch` over `event.type` and check that every case is handled, add `email.received`.

## 0.7.0

- `outbox.whatsapp` covers the WhatsApp API: `sendTemplate()`, `sendReply()`, `listMessages()`, `listConnections()`, `getConnection()`, `connect()`, `disconnect()`, `createOnboardingLink()`, `createTemplate()`, `listTemplates()`, `listTemplatesPage()` and `iterateTemplates()`. They use the client's key, timeout, retries and errors.
- `sendTemplate()` and `sendReply()` carry an idempotency key in the request body (8–128 characters), generated when you don't pass one, so retries never send twice. Errors carry it in `idempotencyKey`. `disconnect()` and `createTemplate()` are not retried automatically.
- `optInConfirmed: true` is required on every template send. A reply takes plain text, `buttons` or a `list`, and the types reject `buttons` and `list` together.
- `WebhookEventType` includes `whatsapp.message.received`, `whatsapp.message.status`, `whatsapp.message.echo`, `whatsapp.connection.created` and `whatsapp.connection.deleted`. `WebhookEvent` is a union keyed on `type`, so `switch (event.type)` gives each event its own `data` type.
- `ErrorCode` includes `recipient_opted_out` (the person replied STOP), `free_campaign_limit`, `list_quality`, `method_not_allowed`, `gone`, `unsupported_media_type` and `bad_gateway`.

## 0.6.0

Requires the matching API release for `message.suppressed` webhooks.

- `WebhookEventType` includes `message.suppressed`: the message was held back and never sent. `MessageEventData` gains `description`; `reason` is a `SuppressionReason` or `known_dead_address`.
- `SuppressionReason` includes `unverified` (Amazon's pre-send address check). `removeSuppression()` removes `manual` and `unverified` suppressions.
- `listMessages()`, `listMessagesPage()` and `iterateMessages()` accept `stream` (`transactional` or `marketing`).
- `MessageDetail` gains `events`, `problem` (a plain-language `DeliveryProblem`), `campaign_id` and `test`. New exported types `MessageStream`, `MessageEvent` and `DeliveryProblem`.

## 0.5.0

Requires the matching API release for `message.deferred` webhooks and the bounce fields.

- `WebhookEventType` includes `message.deferred` (soft bounce or delivery delay, not final). `MessageEventData` gains the optional `bounce_type`, `bounce_subtype`, `diagnostic`, `reason`, `soft_bounce_count`, `suppressed` and `test` fields.

## 0.4.0

Requires the matching API release for paging, `cancelMessage` and suppression paging.

**Breaking (types only; runtime behaviour is unchanged):**
- `Message` is now a union. Content is either `subject` plus `html` and/or `text`, or `template` (with optional `data`). Messages with no content, a subject without a body, or a template mixed with `subject`/`html`/`text` no longer compile; the API rejected the first two and silently ignored the inline content in the third.
- `BatchMessage` is a type alias instead of an interface, so `interface X extends Message` no longer works; use `type X = Message & { … }`.

**Added:**
- Message paging: `listMessagesPage()` returns `{ messages, next }`, `iterateMessages()` walks every page, and all three list methods accept `to` (recipient contains) and `after`.
- `cancelMessage(id)` stops a queued message. Throws `not_cancellable` once sending has started; repeat calls succeed, so it is retried like other safe requests.
- Suppressions: `listSuppressions()`, `listSuppressionsPage()`, `iterateSuppressions()`, `addSuppression(email)` and `removeSuppression(email)` (manual suppressions only; not retried automatically). Need a full-access key.
- `ErrorCode` includes `not_cancellable`.

## 0.3.1

- A 2xx response with an empty or non-JSON body is retried with the same idempotency key instead of failing straight away; if it persists, `OutboxApiError` has code `invalid_response`.
- Errors carry the request's `idempotencyKey`, including the one `send()` generates, so a manual retry cannot duplicate the message.
- Timeouts and network failures after the last retry throw `OutboxConnectionError` (`code`: `timeout` or `connection_error`, original error as `cause`) instead of a raw `TypeError` or `DOMException`. Your own `signal` still rethrows its reason.
- `Retry-After` given as an HTTP date is honoured; `OutboxApiError.retryAfterMs` exposes the hint.
- Tests for these cases and for the CommonJS and ESM type declarations. The publish workflow pins npm to an exact version.

## 0.3.0

- `to` accepts a list; new `cc` and `bcc`. Each recipient gets its own message id, returned in `result.recipients`. Requires the matching API release.
- `attachments` (base64 string or raw bytes, up to 10 files / 10 MB, inline images via `contentId`), custom `headers`, and `metadata` returned by `getMessage()` and in webhooks.
- `OutboxApiError.code` (stable, typed `ErrorCode`) and `OutboxApiError.requestId`. Batch item errors include `code`.
- `verifyWebhook(rawBody, headers, secret)` checks Standard Webhooks signatures (constant-time, 5-minute tolerance) and returns a typed event. Throws `WebhookVerificationError`.

## 0.2.0

- `replyTo` and `toName` message fields (requires the matching API release).
- Automatic retries for timeouts, network errors, 429 and 5xx (`maxRetries`, default 2), honouring `Retry-After`. `send()` generates an idempotency key when none is given, so retries cannot duplicate a message.
- `sendBatch()` for up to 100 messages, and `listMessages()`.
- `apiKey` falls back to `OUTBOX_API_KEY`; `baseUrl` falls back to `OUTBOX_BASE_URL`, then `https://outboxstack.app`.
- Per-request `signal` for cancellation. `User-Agent: outbox-node/<version>` header.
- `OutboxApiError.body` holds the parsed error response. `OutboxError` is the base class for SDK errors.
- `getMessage()` return type now matches the API (`MessageDetail`); the never-populated `events` field was removed.
- Requires Node.js 20.3+ (`AbortSignal.any`).

## 0.1.1

- Initial public release: `send()`, `getMessage()`, idempotency keys, 10s timeout.
