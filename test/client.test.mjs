import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Outbox, OutboxError, OutboxApiError, OutboxConnectionError, MailClient, VERSION, verifyWebhook, WebhookVerificationError } from '../dist/index.js';

const ID = '11111111-1111-4111-8111-111111111111';
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const client = (fetch, opts = {}) => new Outbox({ apiKey: 'test-key', baseUrl: 'https://mail.example.com', fetch, ...opts });

test('ESM and CommonJS expose the client and legacy aliases', () => {
  const require = createRequire(import.meta.url);
  const cjs = require('../dist/index.cjs');
  assert.equal(typeof cjs.Outbox, 'function');
  assert.equal(typeof cjs.MailClient, 'function');
  assert.equal(MailClient, Outbox);
});

test('send authenticates and forwards replyTo, toName and the idempotency key', async () => {
  let request;
  const mail = client(async (url, init) => { request = { url, init }; return json({ id: ID, status: 'queued' }, 202); });
  const message = { from: 'a@example.com', fromName: 'App', to: 'b@example.com', toName: 'Ada Obi', replyTo: 'help@example.com', subject: 'Reset', text: 'Link' };
  const result = await mail.send(message, { idempotencyKey: 'reset:123' });
  assert.equal(result.status, 'queued');
  assert.equal(request.url, 'https://mail.example.com/v1/messages');
  assert.deepEqual(JSON.parse(request.init.body), message);
  assert.equal(request.init.headers.authorization, 'Bearer test-key');
  assert.equal(request.init.headers['idempotency-key'], 'reset:123');
  assert.equal(request.init.headers['user-agent'], `outbox-node/${VERSION}`);
  assert.equal(request.init.redirect, 'error');
  assert.ok(request.init.signal instanceof AbortSignal);
});

test('send retries 5xx and network errors with one stable generated key', async () => {
  const keys = [];
  let calls = 0;
  const mail = client(async (_url, init) => {
    keys.push(init.headers['idempotency-key']);
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return json({ error: 'queue unavailable' }, 503, { 'retry-after': '0' });
    return json({ id: ID, status: 'queued' }, 202);
  });
  assert.equal((await mail.send({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't' })).id, ID);
  assert.equal(calls, 3);
  assert.match(keys[0], /^[0-9a-f-]{36}$/);
  assert.ok(keys.every((k) => k === keys[0]));
});

test('4xx errors are not retried and keep status and body', async () => {
  let calls = 0;
  const mail = client(async () => { calls++; return json({ error: 'Verify your domain' }, 422); });
  await assert.rejects(mail.send({ from: 'a@example.com', to: 'b@example.com', text: 'Link' }), (e) => e instanceof OutboxApiError && e.status === 422 && e.message === 'Verify your domain' && e.body.error === 'Verify your domain');
  assert.equal(calls, 1);
});

test('retries stop at maxRetries and surface the last error', async () => {
  let calls = 0;
  const mail = client(async () => { calls++; return json({ error: 'busy' }, 429, { 'retry-after': '0' }); }, { maxRetries: 1 });
  await assert.rejects(mail.getMessage(ID), { status: 429 });
  assert.equal(calls, 2);
});

test('batch is retried only when every item has an idempotency key', async () => {
  let calls = 0;
  const mail = client(async () => { calls++; return json({ error: 'down' }, 502, { 'retry-after': '0' }); });
  const item = { from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't' };
  await assert.rejects(mail.sendBatch([item, { ...item, idempotencyKey: 'k2' }]), { status: 502 });
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(mail.sendBatch([{ ...item, idempotencyKey: 'k1' }]), { status: 502 });
  assert.equal(calls, 3);
  assert.throws(() => mail.sendBatch([]), /1 to 100/);
});

test('listMessages builds the query and unwraps the list', async () => {
  let url;
  const mail = client(async (u) => { url = u; return json({ messages: [{ id: ID }] }); });
  assert.deepEqual(await mail.listMessages({ status: 'bounced', stream: 'marketing', limit: 10 }), [{ id: ID }]);
  assert.equal(url, 'https://mail.example.com/v1/messages?status=bounced&stream=marketing&limit=10');
});

test('caller abort stops retries immediately', async () => {
  const controller = new AbortController();
  let calls = 0;
  const mail = client(async () => { calls++; controller.abort(); throw new DOMException('aborted', 'AbortError'); });
  await assert.rejects(mail.getMessage(ID, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('configuration is validated before any secret is sent', () => {
  assert.throws(() => new Outbox({ apiKey: 'key', baseUrl: 'http://remote.example' }), /HTTPS/);
  assert.throws(() => new Outbox({ apiKey: 'key', baseUrl: 'https://u:p@remote.example' }), /origin/);
  assert.throws(() => new Outbox({ apiKey: 'key', maxRetries: -1 }), /maxRetries/);
  const saved = process.env.OUTBOX_API_KEY;
  delete process.env.OUTBOX_API_KEY;
  assert.throws(() => new Outbox(), /OUTBOX_API_KEY/);
  process.env.OUTBOX_API_KEY = 'from-env';
  assert.doesNotThrow(() => new Outbox());
  if (saved === undefined) delete process.env.OUTBOX_API_KEY; else process.env.OUTBOX_API_KEY = saved;
  assert.throws(() => client(async () => {}).getMessage('../api-keys'), /UUID/);
});

test('multi-recipient sends pass through and attachments bytes are base64-encoded', async () => {
  let sent;
  const mail = client(async (_u, init) => { sent = JSON.parse(init.body); return json({ id: ID, status: 'queued', recipients: [{ email: 'a@x.com', id: ID, status: 'queued', duplicate: false }, { email: 'b@x.com', id: ID, status: 'queued', duplicate: false }] }, 202); });
  const result = await mail.send({
    from: 'app@x.com', to: ['Ada <a@x.com>'], cc: 'b@x.com', bcc: ['c@x.com'], subject: 's', text: 't',
    headers: { 'X-Entity-Ref': 'inv-1' }, metadata: { order_id: '42' },
    attachments: [{ filename: 'a.txt', content: new TextEncoder().encode('hi') }, { filename: 'b.txt', content: 'aGk=' }],
  });
  assert.equal(result.recipients.length, 2);
  assert.deepEqual(sent.attachments.map((a) => a.content), ['aGk=', 'aGk=']);
  assert.deepEqual(sent.cc, 'b@x.com');
  assert.deepEqual(sent.metadata, { order_id: '42' });
});

test('API errors expose code and request id', async () => {
  const mail = client(async () => json({ error: 'verify example.com', code: 'domain_not_verified', request_id: 'req_abc' }, 422));
  await assert.rejects(mail.send({ from: 'a@x.com', to: 'b@x.com', text: 't' }), (e) => e.code === 'domain_not_verified' && e.requestId === 'req_abc' && e.status === 422);
  const bare = client(async () => new Response('oops', { status: 400, headers: { 'x-request-id': 'req_hdr' } }));
  await assert.rejects(bare.send({ from: 'a@x.com', to: 'b@x.com', text: 't' }), (e) => e.code === 'error' && e.requestId === 'req_hdr');
});

test('an unreadable 2xx body is retried with the same key, then reported with it', async () => {
  const keys = [];
  const flaky = client(async (_u, init) => { keys.push(init.headers['idempotency-key']); return keys.length === 1 ? new Response('', { status: 202 }) : json({ id: ID, status: 'queued', duplicate: true }, 202); });
  assert.equal((await flaky.send({ from: 'a@x.com', to: 'b@x.com', text: 't' })).duplicate, true);
  assert.equal(keys[0], keys[1]);

  const broken = client(async () => new Response('<html>', { status: 202, headers: { 'x-request-id': 'req_1' } }), { maxRetries: 0 });
  await assert.rejects(broken.send({ from: 'a@x.com', to: 'b@x.com', text: 't' }), (e) =>
    e instanceof OutboxApiError && e.code === 'invalid_response' && e.status === 202 && e.requestId === 'req_1' && /^[0-9a-f-]{36}$/.test(e.idempotencyKey));
});

test('timeouts and network failures become OutboxConnectionError carrying the key', async () => {
  // AbortSignal.timeout's timer doesn't hold the event loop open; a real hung socket would.
  const socket = setTimeout(() => {}, 5_000);
  const hang = client((_u, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))), { timeoutMs: 20, maxRetries: 0 });
  await assert.rejects(hang.send({ from: 'a@x.com', to: 'b@x.com', text: 't' }, { idempotencyKey: 'order:7' }), (e) =>
    e instanceof OutboxConnectionError && e instanceof OutboxError && e.code === 'timeout' && e.idempotencyKey === 'order:7' && e.cause.name === 'TimeoutError');
  clearTimeout(socket);

  let calls = 0;
  const down = client(async () => { calls++; throw new TypeError('fetch failed'); }, { maxRetries: 1 });
  await assert.rejects(down.getMessage(ID), (e) => e instanceof OutboxConnectionError && e.code === 'connection_error' && e.idempotencyKey === null && e.cause instanceof TypeError);
  assert.equal(calls, 2);
});

test('Retry-After is honoured as seconds or an HTTP date and exposed on the error', async () => {
  const at = new Date(Date.now() + 5_000).toUTCString();
  const limited = client(async () => json({ error: 'slow down', code: 'rate_limited' }, 429, { 'retry-after': at }), { maxRetries: 0 });
  await assert.rejects(limited.getMessage(ID), (e) => e.code === 'rate_limited' && e.retryAfterMs > 3_000 && e.retryAfterMs <= 5_000);

  let calls = 0;
  const past = client(async () => (++calls === 1 ? json({ error: 'busy' }, 503, { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' }) : json({ id: ID })));
  const started = Date.now();
  assert.equal((await past.getMessage(ID)).id, ID);
  assert.ok(Date.now() - started < 1_000, 'a past date retries immediately');
});

test('iterateMessages follows next until the last page', async () => {
  const urls = [];
  const pages = { '': { messages: [{ id: 'm1' }, { id: 'm2' }], next: 'c1' }, c1: { messages: [{ id: 'm3' }], next: null } };
  const mail = client(async (u) => { urls.push(u); return json(pages[new URL(u).searchParams.get('after') ?? '']); });
  const ids = [];
  for await (const m of mail.iterateMessages({ status: 'sent', to: 'ada', limit: 2 })) ids.push(m.id);
  assert.deepEqual(ids, ['m1', 'm2', 'm3']);
  assert.deepEqual(urls, ['https://mail.example.com/v1/messages?status=sent&to=ada&limit=2', 'https://mail.example.com/v1/messages?status=sent&to=ada&limit=2&after=c1']);
  assert.deepEqual(await mail.listMessagesPage({ after: 'c1' }), pages.c1);
});

test('cancelMessage posts to the message and is retried safely', async () => {
  const calls = [];
  const mail = client(async (u, init) => { calls.push([init.method, u]); return calls.length === 1 ? json({ error: 'down' }, 503, { 'retry-after': '0' }) : json({ id: ID, status: 'cancelled' }); });
  assert.deepEqual(await mail.cancelMessage(ID), { id: ID, status: 'cancelled' });
  assert.deepEqual(calls, [['POST', `https://mail.example.com/v1/messages/${ID}/cancel`], ['POST', `https://mail.example.com/v1/messages/${ID}/cancel`]]);
  assert.throws(() => mail.cancelMessage('../suppressions'), /UUID/);

  const late = client(async () => json({ error: 'this message is already sent', code: 'not_cancellable' }, 409));
  await assert.rejects(late.cancelMessage(ID), (e) => e instanceof OutboxApiError && e.code === 'not_cancellable' && e.status === 409);
});

test('suppressions: page, add, and remove without retrying', async () => {
  const calls = [];
  const mail = client(async (u, init) => {
    calls.push([init.method, u, init.body]);
    if (init.method === 'GET') return json(new URL(u).searchParams.get('after') ? { suppressions: [{ email: 'b@x.com', reason: 'bounce' }], next: null } : { suppressions: [{ email: 'a@x.com', reason: 'manual' }], next: 'c1' });
    if (init.method === 'POST') return json({ email: 'a@x.com' }, 201);
    return json({ error: 'busy' }, 503, { 'retry-after': '0' });
  });
  const emails = [];
  for await (const s of mail.iterateSuppressions({ limit: 1 })) emails.push(s.email);
  assert.deepEqual(emails, ['a@x.com', 'b@x.com']);
  assert.deepEqual((await mail.listSuppressions()).map((s) => s.reason), ['manual']);
  assert.deepEqual(await mail.addSuppression('a@x.com'), { email: 'a@x.com' });
  assert.deepEqual(JSON.parse(calls.find((c) => c[0] === 'POST')[2]), { email: 'a@x.com' });
  await assert.rejects(mail.removeSuppression('a+b@x.com'), { status: 503 });
  assert.deepEqual(calls.filter((c) => c[0] === 'DELETE').map((c) => c[1]), ['https://mail.example.com/v1/suppressions/a%2Bb%40x.com']);
  assert.throws(() => mail.addSuppression('nope'), /valid email/);
});

test('the published types compile for CommonJS and ESM consumers', () => {
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  execFileSync(process.execPath, [tsc, '-p', fileURLToPath(new URL('types/tsconfig.json', import.meta.url))], { stdio: 'pipe' });
});

// Shared vector: the Go signer and PHP verifier are tested against the same values.
const VECTOR = {
  secret: 'whsec_b3V0Ym94LXNoYXJlZC10ZXN0LXZlY3Rvci1rZXktMzI=',
  body: '{"type":"message.delivered","created_at":"2026-10-06T16:00:00Z","data":{"message_id":"11111111-1111-4111-8111-111111111111","to":"ada@example.com","metadata":{"order_id":"42"}}}',
  headers: { 'Webhook-Id': 'msg_2Lrf8Kq', 'webhook-timestamp': '1791300000', 'webhook-signature': 'v0,bogus v1,MCdWC/xo85YYQTUvU1t7W9dodNDOfd581ZfFQByu58U=' },
  now: 1791300000 * 1000 + 60_000,
};

test('verifyWebhook accepts the shared vector and returns the event', async () => {
  const event = await verifyWebhook(VECTOR.body, VECTOR.headers, VECTOR.secret, { now: VECTOR.now });
  assert.equal(event.type, 'message.delivered');
  assert.equal(event.data.metadata.order_id, '42');
  const viaHeaders = await verifyWebhook(new TextEncoder().encode(VECTOR.body), new Headers(VECTOR.headers), VECTOR.secret, { now: VECTOR.now });
  assert.equal(viaHeaders.data.to, 'ada@example.com');
});

test('verifyWebhook rejects tampering, stale timestamps, wrong secrets and missing headers', async () => {
  const reject = (p) => assert.rejects(p, WebhookVerificationError);
  await reject(verifyWebhook(VECTOR.body.replace('42', '43'), VECTOR.headers, VECTOR.secret, { now: VECTOR.now }));
  await reject(verifyWebhook(VECTOR.body, VECTOR.headers, VECTOR.secret, { now: VECTOR.now + 10 * 60_000 }));
  await reject(verifyWebhook(VECTOR.body, VECTOR.headers, 'whsec_' + btoa('another-secret-another-secret!!'), { now: VECTOR.now }));
  await reject(verifyWebhook(VECTOR.body, { 'webhook-id': 'x' }, VECTOR.secret, { now: VECTOR.now }));
});

const TEMPLATE = { to: '2348035550101', templateName: 'fee_reminder', language: 'en', optInConfirmed: true, parameters: ['Ngozi'], phoneNumberId: '1490469050811758' };

test('whatsapp.sendTemplate puts a generated key in the body and retries a 503 with the same key', async () => {
  const calls = [];
  const mail = client(async (u, init) => {
    calls.push({ method: init.method, url: u, body: JSON.parse(init.body), keyHeader: init.headers['idempotency-key'] });
    return calls.length === 1 ? json({ error: 'down' }, 503, { 'retry-after': '0' }) : json({ id: ID, status: 'accepted', providerId: 'wamid.1' }, 202);
  });
  assert.deepEqual(await mail.whatsapp.sendTemplate(TEMPLATE), { id: ID, status: 'accepted', providerId: 'wamid.1' });
  assert.equal(calls.length, 2);
  const key = calls[0].body.idempotencyKey;
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for (const c of calls) {
    assert.equal(c.method, 'POST');
    assert.equal(c.url, 'https://mail.example.com/v1/whatsapp/messages');
    assert.deepEqual(c.body, { ...TEMPLATE, idempotencyKey: key });
    assert.equal(c.keyHeader, undefined);
  }
});

test('whatsapp.sendTemplate uses the caller key verbatim and validates its length', async () => {
  let body;
  const mail = client(async (_u, init) => { body = JSON.parse(init.body); return json({ id: ID, status: 'accepted' }); });
  assert.deepEqual(await mail.whatsapp.sendTemplate(TEMPLATE, { idempotencyKey: 'invoice-8231-reminder-1' }), { id: ID, status: 'accepted' });
  assert.equal(body.idempotencyKey, 'invoice-8231-reminder-1');
  assert.throws(() => mail.whatsapp.sendTemplate(TEMPLATE, { idempotencyKey: 'short' }), /8–128/);
  assert.throws(() => mail.whatsapp.sendTemplate(TEMPLATE, { idempotencyKey: 'x'.repeat(129) }), /8–128/);
});

test('whatsapp.sendReply posts buttons to the replies endpoint', async () => {
  let request;
  const mail = client(async (u, init) => { request = { url: u, method: init.method, body: JSON.parse(init.body) }; return json({ id: ID, status: 'accepted', providerId: 'wamid.2' }, 202); });
  const reply = { to: '2348035550101', text: 'Pick a session', replyTo: 'wamid.in', header: 'Training', buttons: [{ id: 'am', title: 'Morning' }, { id: 'pm', title: 'Evening' }] };
  assert.deepEqual(await mail.whatsapp.sendReply(reply, { idempotencyKey: 'reply-wamid-in-1' }), { id: ID, status: 'accepted', providerId: 'wamid.2' });
  assert.deepEqual(request, { url: 'https://mail.example.com/v1/whatsapp/replies', method: 'POST', body: { ...reply, idempotencyKey: 'reply-wamid-in-1' } });
});

test('whatsapp.listTemplatesPage maps an empty cursor to null and null templates to []', async () => {
  const urls = [];
  const mail = client(async (u) => { urls.push(u); return json({ templates: null, nextCursor: '' }); });
  assert.deepEqual(await mail.whatsapp.listTemplatesPage({ phoneNumberId: '1490469050811758' }), { templates: [], next: null });
  assert.deepEqual(urls, ['https://mail.example.com/v1/whatsapp/templates?phoneNumberId=1490469050811758']);
});

test('whatsapp.iterateTemplates walks pages by passing after', async () => {
  const urls = [];
  const pages = { '': { templates: [{ id: 't1' }, { id: 't2' }], nextCursor: 'c1' }, c1: { templates: [{ id: 't3' }], nextCursor: '' } };
  const mail = client(async (u) => { urls.push(u); return json(pages[new URL(u).searchParams.get('after') ?? '']); });
  const ids = [];
  for await (const t of mail.whatsapp.iterateTemplates({ phoneNumberId: '1490469050811758' })) ids.push(t.id);
  assert.deepEqual(ids, ['t1', 't2', 't3']);
  assert.deepEqual(urls, ['https://mail.example.com/v1/whatsapp/templates?phoneNumberId=1490469050811758', 'https://mail.example.com/v1/whatsapp/templates?phoneNumberId=1490469050811758&after=c1']);
  assert.deepEqual((await mail.whatsapp.listTemplates()).map((t) => t.id), ['t1', 't2']);
});

test('whatsapp.disconnect validates the id and is not retried', async () => {
  const calls = [];
  const mail = client(async (u, init) => { calls.push([init.method, u]); return json({ error: 'busy' }, 503, { 'retry-after': '0' }); });
  assert.throws(() => mail.whatsapp.disconnect('../connection'), (e) => e instanceof OutboxError && /5–30 digits/.test(e.message));
  assert.throws(() => mail.whatsapp.disconnect('123'), /5–30 digits/);
  assert.deepEqual(calls, []);
  await assert.rejects(mail.whatsapp.disconnect('1490469050811758'), { status: 503 });
  assert.deepEqual(calls, [['DELETE', 'https://mail.example.com/v1/whatsapp/connections/1490469050811758']]);

  const ok = client(async () => json({ ok: true, disconnected: true, phoneNumberId: '1490469050811758' }));
  assert.deepEqual(await ok.whatsapp.disconnect('1490469050811758'), { ok: true, disconnected: true, phoneNumberId: '1490469050811758' });
});

test('whatsapp.createTemplate sends phoneNumberId in the query and is not retried', async () => {
  const calls = [];
  const mail = client(async (u, init) => { calls.push([init.method, u, JSON.parse(init.body)]); return json({ error: 'busy' }, 503, { 'retry-after': '0' }); });
  const template = { name: 'match_day', language: 'en', category: 'UTILITY', body: 'Hi {{1}}, kick-off is at 10.', examples: ['Ngozi'] };
  await assert.rejects(mail.whatsapp.createTemplate(template, { phoneNumberId: '1490469050811758' }), { status: 503 });
  assert.deepEqual(calls, [['POST', 'https://mail.example.com/v1/whatsapp/templates?phoneNumberId=1490469050811758', template]]);

  const ok = client(async () => json({ id: '1092837465012345', status: 'PENDING', category: 'UTILITY' }, 201));
  assert.deepEqual(await ok.whatsapp.createTemplate(template), { id: '1092837465012345', status: 'PENDING', category: 'UTILITY' });
});

test('whatsapp connection calls: get, list, connect and onboarding link', async () => {
  const calls = [];
  const connection = { wabaId: '102938475610293', phoneNumberId: '1490469050811758', displayPhoneNumber: '+234 803 555 0101', externalRef: 'academy_42' };
  const mail = client(async (u, init) => {
    calls.push([init.method, u, init.body === undefined ? undefined : JSON.parse(init.body)]);
    if (u.endsWith('/connections')) return json({ connections: [connection] });
    if (init.method === 'GET') return json({ connection: u.includes('9999999') ? null : connection });
    if (init.method === 'PUT') return json({ ok: true });
    return json({ token: 'wol_1', url: 'https://outboxstack.app/connect/whatsapp#wol_1', expiresAt: '2026-12-20T10:00:00Z' }, 201);
  });
  assert.deepEqual(await mail.whatsapp.getConnection({ phoneNumberId: '1490469050811758' }), connection);
  assert.equal(await mail.whatsapp.getConnection({ phoneNumberId: '9999999' }), null);
  assert.deepEqual(await mail.whatsapp.listConnections(), [connection]);
  const input = { wabaId: '102938475610293', phoneNumberId: '1490469050811758', accessToken: 'EAAG-system-user-token-123' };
  assert.deepEqual(await mail.whatsapp.connect(input), { ok: true });
  const link = { externalRef: 'academy_42', label: 'Ikeja Stars', redirectUrl: 'https://app.example.com/done' };
  assert.deepEqual(await mail.whatsapp.createOnboardingLink(link), { token: 'wol_1', url: 'https://outboxstack.app/connect/whatsapp#wol_1', expiresAt: '2026-12-20T10:00:00Z' });
  assert.deepEqual(calls, [
    ['GET', 'https://mail.example.com/v1/whatsapp/connection?phoneNumberId=1490469050811758', undefined],
    ['GET', 'https://mail.example.com/v1/whatsapp/connection?phoneNumberId=9999999', undefined],
    ['GET', 'https://mail.example.com/v1/whatsapp/connections', undefined],
    ['PUT', 'https://mail.example.com/v1/whatsapp/connection', input],
    ['POST', 'https://mail.example.com/v1/whatsapp/onboarding-links', link],
  ]);
});

test('whatsapp.listMessages filters by number and unwraps the list', async () => {
  let url;
  const record = { id: ID, phone_number_id: '1490469050811758', kind: 'template', recipient: '2348035550101', template_name: 'fee_reminder', language: 'en', provider_id: 'wamid.1', status: 'read', error_code: null, created_at: '2026-12-19T10:00:00Z' };
  const mail = client(async (u) => { url = u; return json({ messages: [record] }); });
  assert.deepEqual(await mail.whatsapp.listMessages({ phoneNumberId: '1490469050811758' }), [record]);
  assert.equal(url, 'https://mail.example.com/v1/whatsapp/messages?phoneNumberId=1490469050811758');
});

test('a recipient_opted_out error carries the code and the idempotency key', async () => {
  let calls = 0;
  const mail = client(async () => { calls++; return json({ error: 'recipient replied STOP', code: 'recipient_opted_out', request_id: 'req_wa' }, 403); });
  await assert.rejects(mail.whatsapp.sendTemplate(TEMPLATE, { idempotencyKey: 'invoice-8231-reminder-1' }), (e) =>
    e instanceof OutboxApiError && e.status === 403 && e.code === 'recipient_opted_out' && e.idempotencyKey === 'invoice-8231-reminder-1' && e.requestId === 'req_wa');
  assert.equal(calls, 1);
  const generated = client(async () => json({ error: 'stop', code: 'recipient_opted_out' }, 403));
  await assert.rejects(generated.whatsapp.sendReply({ to: '2348035550101', text: 'hi' }), (e) => /^[0-9a-f-]{36}$/.test(e.idempotencyKey));
});

async function sign(body, secret, id, timestamp) {
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) => c.charCodeAt(0)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  return 'v1,' + btoa(String.fromCharCode(...mac));
}

test('verifyWebhook returns a signed whatsapp.message.received event', async () => {
  const body = JSON.stringify({ type: 'whatsapp.message.received', created_at: '2026-12-19T10:00:00Z', data: { message_id: 'wamid.in', from: '2348035550101', profile_name: 'Ngozi', type: 'interactive', text: 'Morning', reply_id: 'wamid.out', timestamp: '1791300000', phone_number_id: '1490469050811758', waba_id: '102938475610293', external_ref: 'academy_42', interactive_type: 'button_reply', interactive_id: 'am' } });
  const headers = { 'webhook-id': 'msg_wa1', 'webhook-timestamp': '1791300000', 'webhook-signature': await sign(body, VECTOR.secret, 'msg_wa1', '1791300000') };
  const event = await verifyWebhook(body, headers, VECTOR.secret, { now: VECTOR.now });
  assert.deepEqual(event, JSON.parse(body));
  await assert.rejects(verifyWebhook(body.replace('Morning', 'Evening'), headers, VECTOR.secret, { now: VECTOR.now }), WebhookVerificationError);
});

test('verifyWebhook returns a signed email.received event', async () => {
  const body = '{"type":"email.received","created_at":"2026-12-24T10:00:00Z","data":{"inbound_id":"0b7c2f0e-6a57-4a2e-9a43-1d0f1f6f8a11","received_at":"2026-12-24T10:00:00Z","from":{"address":"ada@example.com","name":"Ada"},"to":["r-abc@reply.example.com"],"cc":[],"reply_to":[],"subject":"Re: Invoice 104","text":"Paid today.","html":"","headers":[{"name":"From","value":"Ada \\u003cada@example.com\\u003e"},{"name":"To","value":"r-abc@reply.example.com"},{"name":"Subject","value":"Re: Invoice 104"},{"name":"Message-Id","value":"\\u003cm2@example.com\\u003e"},{"name":"In-Reply-To","value":"\\u003cm1@example.com\\u003e"},{"name":"References","value":"\\u003cm1@example.com\\u003e"},{"name":"Content-Type","value":"multipart/mixed; boundary=b"}],"header_message_id":"\\u003cm2@example.com\\u003e","in_reply_to":"\\u003cm1@example.com\\u003e","references":["\\u003cm1@example.com\\u003e"],"auto_reply":{"detected":false},"verdicts":{"spam":"PASS","virus":"PASS","spf":"PASS","dkim":"GRAY","dmarc":""},"attachments":[{"filename":"receipt.pdf","content_type":"application/pdf","size":3}],"truncated":false}}';
  const headers = { 'webhook-id': 'msg_in1', 'webhook-timestamp': '1791300000', 'webhook-signature': await sign(body, VECTOR.secret, 'msg_in1', '1791300000') };
  const event = await verifyWebhook(body, headers, VECTOR.secret, { now: VECTOR.now });
  assert.equal(event.type, 'email.received');
  assert.deepEqual([event.data.from, event.data.to, event.data.auto_reply, event.data.header_message_id], [{ address: 'ada@example.com', name: 'Ada' }, ['r-abc@reply.example.com'], { detected: false }, '<m2@example.com>']);
  assert.deepEqual(event.data.attachments, [{ filename: 'receipt.pdf', content_type: 'application/pdf', size: 3 }]);
});
