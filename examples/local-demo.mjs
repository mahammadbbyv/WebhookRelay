import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';

const secret = 'synthetic-demo-secret';
const compatibilityDate = '2026-12-01';
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [
  {
    name: 'relay', modules: true, compatibilityDate,
    script: readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8'),
    bindings: { WEBHOOK_SECRET: secret, DESTINATION_URL: 'https://receiver.example/hooks' },
    outboundService: 'receiver', // Every outbound fetch stays in this local runtime.
    durableObjects: { INTAKE_GATE: { className: 'IntakeGate', useSQLite: true } },
    queueProducers: { EVENTS: 'events', DEAD_LETTER: 'dead' },
    queueConsumers: { events: { maxBatchTimeout: 1, maxRetries: 3, deadLetterQueue: 'dead' } }
  },
  {
    name: 'receiver', modules: true, compatibilityDate,
    script: readFileSync(new URL('./receiver.mjs', import.meta.url), 'utf8')
  },
  {
    name: 'dead-letter-observer', modules: true, compatibilityDate,
    script: 'const events=[]; export default { queue(batch) { events.push(...batch.messages.map(m=>m.body)); }, fetch() { return Response.json(events); } }',
    queueConsumers: { dead: { maxBatchTimeout: 1 } }
  }
] }));

try {
  const relay = await mf.getWorker('relay');
  const receiver = await mf.getWorker('receiver');
  const dead = await mf.getWorker('dead-letter-observer');
  const timestamp = Math.floor(Date.now() / 1000);
  const bodies = Object.fromEntries(['success', 'retry', 'reject'].map(scenario => [scenario, JSON.stringify({ event: 'order.created', scenario })]));
  const send = (body, valid = true) => {
    const signature = valid ? createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex') : '0'.repeat(64);
    return relay.fetch('https://relay.example/webhooks', { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-webhook-timestamp': String(timestamp), 'x-webhook-signature': `sha256=${signature}` } });
  };
  const accept = async body => {
    const response = await send(body);
    assert.equal(response.status, 202);
    return (await response.json()).id;
  };
  const [success, duplicate, retry, reject] = await Promise.all([
    accept(bodies.success), accept(bodies.success), accept(bodies.retry), accept(bodies.reject)
  ]);
  assert.equal(success, duplicate);
  assert.equal(new Set([success, retry, reject]).size, 3);
  assert.equal((await send(bodies.success, false)).status, 401);
  console.log('Intake: 3 distinct events accepted, identical replay reused its ID, invalid signature rejected.');
  console.log('Waiting for the real queue retry (30 seconds)...');

  let state, deadLetters;
  const deadline = Date.now() + 55_000;
  do {
    state = await (await receiver.fetch('https://receiver.example/state')).json();
    deadLetters = await (await dead.fetch('https://observer.example/events')).json();
    if (state.delivered.length >= 2 && deadLetters.length >= 1) break;
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  const attemptsFor = key => state.attempts.filter(item => item.key === key);
  assert.deepEqual(attemptsFor(success), [{ key: success, raw: bodies.success, status: 204 }]);
  assert.deepEqual(attemptsFor(retry), [
    { key: retry, raw: bodies.retry, status: 503 }, { key: retry, raw: bodies.retry, status: 204 }
  ]);
  assert.deepEqual(attemptsFor(reject), [{ key: reject, raw: bodies.reject, status: 422 }]);
  assert.equal(state.attempts.length, 4);
  assert.deepEqual(new Set(state.delivered.map(item => item.key)), new Set([success, retry]));
  assert.equal(deadLetters.length, 1);
  assert.equal(deadLetters[0].id, reject);
  assert.equal(deadLetters[0].body, bodies.reject);
  console.log('Delivery: success -> 204; retry -> 503, then 204 with the same key; reject -> 422 and dead-letter queue.');
  console.log('Local demo passed; no external requests or deployment.');
} finally {
  await mf.dispose();
}
