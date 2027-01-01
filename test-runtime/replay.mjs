import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';

const secret = 'local-runtime-only-secret';
const body = '{"event":"demo"}';
const timestamp = Math.floor(Date.now() / 1000);
function headers(stamp) {
  const signature = createHmac('sha256', secret).update(stamp + '.' + body).digest('hex');
  return { 'content-type': 'application/json', 'x-webhook-timestamp': String(stamp),
    'x-webhook-signature': 'sha256=' + signature };
}

const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [
    {
      name: 'relay', modules: true,
      script: readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8'),
      compatibilityDate: '2026-12-01',
      bindings: { WEBHOOK_SECRET: secret },
      durableObjects: { INTAKE_GATE: { className: 'IntakeGate', useSQLite: true } },
      queueProducers: { EVENTS: 'events', DEAD_LETTER: 'dead' }
    },
    {
      name: 'collector', modules: true,
      // Collect the actual local queue deliveries without contacting an external receiver.
      script: 'let events=[]; export default {queue(batch){events.push(...batch.messages.map(m=>m.body));}, fetch(){return Response.json(events)}}',
      compatibilityDate: '2026-12-01', queueConsumers: { events: { maxBatchTimeout: 1 } }
    }
  ]
}));

try {
  const relay = await mf.getWorker('relay');
  const collector = await mf.getWorker('collector');
  const send = stamp => relay.fetch('https://relay.example/webhooks', {
    method: 'POST', headers: headers(stamp), body
  });
  const responses = await Promise.all(Array.from({ length: 6 }, () => send(timestamp)));
  for (const response of responses) assert.equal(response.status, 202);
  const results = await Promise.all(responses.map(response => response.json()));
  assert.equal(new Set(results.map(result => result.id)).size, 1);

  // The same body signed with a different timestamp is a distinct event.
  const second = await send(timestamp - 1);
  assert.equal(second.status, 202);
  const distinct = await second.json();
  assert.notEqual(distinct.id, results[0].id);
  // Invalid auth and old timestamps cannot produce queue deliveries.
  const expired = await send(timestamp - 301);
  assert.equal(expired.status, 401);

  // Give the local queue time to dispatch all messages and allow the
  // collector to receive them. All sends above have already completed.
  let events = [];
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    events = await (await collector.fetch('https://collector.example/events')).json();
    if (events.length >= 2) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  events = await (await collector.fetch('https://collector.example/events')).json();
  assert.equal(events.length, 2);
  assert.deepEqual(new Set(events.map(event => event.id)), new Set([results[0].id, distinct.id]));
  assert.ok(events.every(event => event.body === body));
  console.log('Local Workers runtime: six concurrent identical requests queued once; distinct request queued separately.');
} finally {
  await mf.dispose();
}
