import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../src/index.mjs';
import { mockIntakeGate } from '../test-support/intake-gate.mjs';

const secret = 'local-test-secret-not-for-production';
const now = () => String(Math.floor(Date.now() / 1000));
const signature = (timestamp, body, key = secret) =>
  'sha256=' + createHmac('sha256', key).update(timestamp + '.').update(body).digest('hex');

function setup(send) {
  const messages = [];
  const env = { WEBHOOK_SECRET: secret, EVENTS: { send: send ?? (async message => messages.push(message)) } };
  env.INTAKE_GATE = mockIntakeGate(env).namespace;
  return { env, messages };
}
function request(body = '{"event":"created"}', opts = {}) {
  const timestamp = opts.timestamp ?? now();
  const headers = { 'content-type': 'application/json', 'x-webhook-timestamp': timestamp,
    'x-webhook-signature': signature(timestamp, body), ...opts.headers };
  return new Request('https://relay.example/webhooks', {method: 'POST', headers, body});
}
test('signed JSON is queued before acknowledgement; raw body is preserved', async () => {
  const { env, messages } = setup();
  const payload = '{ "event": "created", "text": "café" }';
  const response = await worker.fetch(request(payload), env);
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(messages.length, 1);
  assert.equal(accepted.id, messages[0].id);
  assert.match(accepted.id, /^[0-9a-f-]{36}$/);
  assert.equal(messages[0].body, payload);
  assert.ok(Number.isFinite(Date.parse(messages[0].receivedAt)));
});
test('bad signature is rejected without enqueueing', async () => {
  const { env, messages } = setup();
  const response = await worker.fetch(request('{}', {headers:{'x-webhook-signature': 'sha256=' + '0'.repeat(64)}}), env);
  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);
});
test('tampered signed body is rejected', async () => {
  const { env, messages } = setup();
  const timestamp = now();
  const response = await worker.fetch(request('{"tampered":true}', {timestamp, headers:{'x-webhook-signature':signature(timestamp,'{}')}}), env);
  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);
});
test('old and future timestamps are rejected', async () => {
  const { env, messages } = setup();
  for (const delta of [-301, 301]) {
    const timestamp = String(Number(now()) + delta);
    assert.equal((await worker.fetch(request('{}',{timestamp}),env)).status,401);
  }
  assert.equal(messages.length,0);
});
test('invalid JSON is rejected even when signed', async () => {
  const { env, messages } = setup();
  assert.equal((await worker.fetch(request('{'),env)).status,400);
  assert.equal(messages.length,0);
});
test('unsupported content type is rejected', async () => {
  const { env, messages } = setup();
  assert.equal((await worker.fetch(request('{}',{headers:{'content-type':'text/plain'}}),env)).status,415);
  assert.equal(messages.length,0);
});
test('oversized body is rejected even without content-length', async () => {
  const { env, messages } = setup();
  assert.equal((await worker.fetch(request(JSON.stringify('x'.repeat(65536))),env)).status,413);
  assert.equal(messages.length,0);
});
test('queue failure is not acknowledged', async () => {
  const { env } = setup(async () => { throw Error('internal broker connection details'); });
  const response = await worker.fetch(request(), env);
  assert.equal(response.status,503);
  assert.doesNotMatch(await response.text(), /internal broker connection details/);
});
test('missing secret fails closed', async () => {
  const { env, messages } = setup();
  delete env.WEBHOOK_SECRET;
  assert.equal((await worker.fetch(request(),env)).status,503);
  assert.equal(messages.length,0);
});
test('health and routing', async () => {
  const { env, messages } = setup();
  assert.equal((await worker.fetch(new Request('https://relay.example/health'),env)).status,200);
  assert.equal((await worker.fetch(new Request('https://relay.example/webhooks'),env)).status,405);
  assert.equal((await worker.fetch(new Request('https://relay.example/unknown'),env)).status,404);
  assert.equal(messages.length,0);
});
test('oversized serialized message is rejected before queue send', async () => {
  const { env, messages } = setup();
  const body = '\n'.repeat(63 * 1024) + '{}';
  assert.equal((await worker.fetch(request(body),env)).status,413);
  assert.equal(messages.length,0);
});
test('malformed signature and missing timestamp fail closed', async () => {
  const { env, messages } = setup();
  assert.equal((await worker.fetch(request('{}',{headers:{'x-webhook-signature':'sha256=xyz'}}),env)).status,401);
  const req = request();
  req.headers.delete('x-webhook-timestamp');
  assert.equal((await worker.fetch(req,env)).status,401);
  assert.equal(messages.length,0);
});
