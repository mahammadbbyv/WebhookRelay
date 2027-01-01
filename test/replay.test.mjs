import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as relay from '../src/index.mjs';
import { mockIntakeGate } from '../test-support/intake-gate.mjs';

const secret = 'local-test-secret';
const payload = '{"type":"payment.created"}';
const now = () => String(Math.floor(Date.now() / 1000));
function request(timestamp, body = payload, key = secret) {
  const sig = createHmac('sha256', key).update(timestamp + '.').update(body).digest('hex');
  return new Request('https://relay.example/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-timestamp': timestamp,
      'x-webhook-signature': 'sha256=' + sig },
    body
  });
}

function fixture() {
  const messages = [];
  let queueError = false;
  const env = { WEBHOOK_SECRET: secret, EVENTS: { async send(event) {
    if (queueError) throw new Error('queue secret detail');
    await new Promise(resolve => setTimeout(resolve, 1));
    messages.push(event);
  } } };
  const gate = mockIntakeGate(env);
  env.INTAKE_GATE = gate.namespace;
  return { env, messages, ...gate,
    setQueueError(value) { queueError = value; } };
}
async function submit(f, timestamp, body = payload, key = secret) {
  const response = await relay.default.fetch(request(timestamp, body, key), f.env);
  return { status: response.status, body: await response.json() };
}

test('identical signed requests enqueue once and return the same ID', async () => {
  const f = fixture(), stamp = now();
  const a = await submit(f, stamp);
  const b = await submit(f, stamp);
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  assert.equal(f.messages.length, 1);
  assert.deepEqual(a.body, b.body);
  assert.equal(a.body.id, f.messages[0].id);
});
test('simultaneous identical requests enqueue once', async () => {
  const f = fixture(), stamp = now();
  const results = await Promise.all(Array.from({ length: 8 }, () => submit(f, stamp)));
  assert.ok(results.every(x => x.status === 202 && x.body.id === results[0].body.id));
  assert.equal(f.messages.length, 1);
});
test('queue failure does not mark the request accepted', async () => {
  const f = fixture(), stamp = now();
  f.setQueueError(true);
  const failed = await submit(f, stamp);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(JSON.stringify(failed.body), /secret detail/);
  f.setQueueError(false);
  assert.equal((await submit(f, stamp)).status, 202);
  assert.equal((await submit(f, stamp)).status, 202);
  assert.equal(f.messages.length, 1);
});
test('durable acceptance survives object restart', async () => {
  const f = fixture(), stamp = now();
  const first = await submit(f, stamp);
  f.restart();
  const second = await submit(f, stamp);
  assert.equal(first.status, 202);
  assert.deepEqual(first, second);
  assert.equal(f.messages.length, 1);
});
test('failed persistence after queue send stays retryable with the same ID', async () => {
  const f = fixture(), stamp = now();
  f.setStorageError(true);
  assert.equal((await submit(f, stamp)).status, 503);
  assert.equal(f.messages.length, 1);
  f.setStorageError(false);
  f.restart();
  assert.equal((await submit(f, stamp)).status, 202);
  assert.equal((await submit(f, stamp)).status, 202);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[0].id, f.messages[1].id);
});
test('different timestamps or bodies identify separate events', async () => {
  const f = fixture(), stamp = now();
  const results = await Promise.all([
    submit(f, stamp),
    submit(f, String(Number(stamp) - 1)),
    submit(f, stamp, '{"type":"payment.failed"}')
  ]);
  assert.equal(f.messages.length, 3);
  assert.equal(new Set(results.map(x => x.body.id)).size, 3);
});
test('invalid authentication cannot touch replay storage', async () => {
  const f = fixture(), stamp = now();
  assert.equal((await submit(f, stamp, payload, 'wrong')).status, 401);
  assert.equal((await submit(f, String(Number(stamp) - 301))).status, 401);
  assert.equal(f.lookups(), 0);
  assert.equal(f.messages.length, 0);
});
test('replay storage schedules cleanup after the full signature window', async () => {
  const f = fixture(), stamp = now();
  await submit(f, stamp);
  const [state] = f.stores.values();
  assert.ok(state.alarmAt > (Number(stamp) + 301) * 1000);
  assert.equal(state.data.size, 1);
  await [...f.objects.values()][0].alarm();
  assert.equal(state.data.size, 0);
  assert.equal(state.alarmAt, null);
});
test('a request that expires while waiting for the gate cannot enqueue', async () => {
  const sent = [];
  const gate = new relay.IntakeGate({
    storage: { async get() {}, async setAlarm() {}, async put() {} },
    async blockConcurrencyWhile(fn) { return fn(); }
  }, { EVENTS: { async send(event) { sent.push(event); } } });
  const response = await gate.fetch(new Request('https://internal/accept', {
    method: 'POST',
    body: JSON.stringify({ event: { id: 'test', body: payload }, expiresAt: Date.now() - 1 })
  }));
  assert.equal(response.status, 401);
  assert.equal(sent.length, 0);
});
test('missing gate binding fails closed', async () => {
  const f = fixture();
  delete f.env.INTAKE_GATE;
  assert.equal((await submit(f, now())).status, 503);
  assert.equal(f.messages.length, 0);
});
