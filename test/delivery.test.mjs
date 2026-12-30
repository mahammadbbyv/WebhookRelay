import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverBatch } from '../src/delivery.mjs';
import worker from '../src/index.mjs';
import { mockIntakeGate } from '../test-support/intake-gate.mjs';

const endpoint = 'https://receiver.example/hooks';
const event = { id: 'f1a6a47a-02a4-4d8e-8f81-30f298ab33e7', receivedAt: '2026-12-30T06:00:00.000Z', body: '{ "value": 42 }' };
const silent = { info() {}, warn() {} };
function msg(body = event, attempts = 1) {
  const actions = [];
  return { body, attempts, actions, ack() { actions.push(['ack']); }, retry(options) { actions.push(['retry', options]); } };
}
function setup() {
  const dead = [];
  return { dead, env: { DESTINATION_URL: endpoint, DEAD_LETTER: { async send(body) { dead.push(body); } } } };
}
const batch = (...messages) => ({ messages });
const status = code => new Response(null, { status: code });
const run = (messages, env, fetcher) => deliverBatch(batch(...messages), env, { fetcher, logger: silent });

test('successful delivery uses fixed destination, raw body and stable event id', async () => {
  const {env, dead} = setup();
  const m = msg();
  let calls = 0;
  await run([m], env, async (url, options) => {
    calls++;
    assert.equal(url, endpoint);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.body, event.body);
    assert.equal(new Headers(options.headers).get('idempotency-key'), event.id);
    assert.equal(new Headers(options.headers).get('content-type'), 'application/json');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(m.actions, []);
    return status(204);
  });
  assert.equal(calls, 1);
  assert.deepEqual(m.actions, [['ack']]);
  assert.deepEqual(dead, []);
});

test('retryable responses use growing bounded backoff, without ack', async () => {
  const {env, dead} = setup();
  for (const [code, attempts, delaySeconds] of [[408,1,30],[429,2,60],[503,3,120],[500,10,900]]) {
    const m = msg(event, attempts);
    await run([m], env, async () => status(code));
    assert.deepEqual(m.actions, [['retry', {delaySeconds}]]);
  }
  assert.deepEqual(dead, []);
});

test('honors a bounded Retry-After on rate limit', async () => {
  const {env} = setup();
  const m = msg();
  await run([m], env, async () => new Response(null, {status:429,headers:{'Retry-After':'180'}}));
  assert.deepEqual(m.actions, [['retry',{delaySeconds:180}]]);
  const high = msg();
  await run([high],env,async()=>new Response(null,{status:429,headers:{'Retry-After':'3600'}}));
  assert.deepEqual(high.actions,[['retry',{delaySeconds:900}]]);
});

test('network failures are retried without exposing exception details', async () => {
  const {env} = setup();
  const m = msg();
  const logs = [];
  await deliverBatch(batch(m),env,{fetcher:async()=>{throw Error('private payload secret')},logger:{info:x=>logs.push(x),warn:x=>logs.push(x)}});
  assert.deepEqual(m.actions,[['retry',{delaySeconds:30}]]);
  assert.doesNotMatch(JSON.stringify(logs),/private payload secret/);
});

test('permanent failure is dead-lettered before ack, redirects are not followed', async () => {
  const {env,dead} = setup();
  for(const code of [302,400,401,404,422]) {
    const m = msg();
    env.DEAD_LETTER.send = async value => { assert.deepEqual(m.actions, []); dead.push(value); };
    await run([m],env,async()=>status(code));
    assert.deepEqual(m.actions,[['ack']]);
  }
  assert.deepEqual(dead,Array(5).fill(event));
});

test('failed dead-letter write retries rather than losing the event', async () => {
  const {env} = setup();
  env.DEAD_LETTER.send = async()=>{throw Error('unavailable')};
  const m=msg();
  await run([m],env,async()=>status(400));
  assert.deepEqual(m.actions,[['retry',{delaySeconds:30}]]);
});

test('invalid destination configuration never sends and retries', async () => {
  const {env} = setup();
  for(const destination of [undefined,'http://receiver.example','https://user:pass@receiver.example','https://receiver.example/#fragment']) {
    const m=msg();
    let calls=0;
    await run([m],{...env,DESTINATION_URL:destination},async()=>{calls++;return status(200);});
    assert.equal(calls,0);
    assert.deepEqual(m.actions,[['retry',{delaySeconds:30}]]);
  }
});

test('malformed event is dead-lettered and cannot trigger a network call', async () => {
  const {env,dead}=setup();
  const m=msg({id:'bad',body:'{}'});
  let calls=0;
  await run([m],env,async()=>{calls++;return status(200);});
  assert.equal(calls,0);
  assert.deepEqual(m.actions,[['ack']]);
  assert.deepEqual(dead,[m.body]);
});

test('mixed batch settles each message independently', async () => {
  const {env,dead}=setup();
  const messages=[msg(),msg({...event,id:'f1a6a47a-02a4-4d8e-8f81-30f298ab33e8'}),msg({...event,id:'f1a6a47a-02a4-4d8e-8f81-30f298ab33e9'})];
  let i=0;
  await run(messages,env,async()=>status([204,503,400][i++]));
  assert.deepEqual(messages.map(m=>m.actions),[[['ack']],[['retry',{delaySeconds:30}]],[['ack']]]);
  assert.deepEqual(dead,[messages[2].body]);
});

test('Worker exposes queue handler wired to delivery consumer', async () => {
  const m=msg();
  await worker.queue(batch(m),{});
  assert.deepEqual(m.actions,[['retry',{delaySeconds:30}]]);
});

test('signed intake and queued delivery preserve event ID across retries', async () => {
  const { createHmac } = await import('node:crypto');
  const {env} = setup();
  const queue = [];
  env.WEBHOOK_SECRET = 'test-only-key';
  env.EVENTS = {async send(value) {queue.push(value);}};
  env.INTAKE_GATE = mockIntakeGate(env).namespace;
  const body = '{ "event": "order.created" }';
  const timestamp = String(Math.floor(Date.now()/1000));
  const signature = createHmac('sha256',env.WEBHOOK_SECRET).update(timestamp+'.'+body).digest('hex');
  const response = await worker.fetch(new Request('https://relay.example/webhooks',{method:'POST',body,headers:{
    'content-type':'application/json','x-webhook-timestamp':timestamp,'x-webhook-signature':'sha256='+signature
  }}),env);
  assert.equal(response.status,202);
  const {id}=await response.json();
  assert.equal(queue.length,1);
  const captured=[];
  const fetcher=async(_,options)=>{captured.push({id:new Headers(options.headers).get('idempotency-key'),body:options.body});return status(captured.length===1?503:204);};
  const first=msg(queue[0],1);
  const second=msg(queue[0],2);
  await run([first],env,fetcher);
  await run([second],env,fetcher);
  assert.deepEqual(first.actions,[['retry',{delaySeconds:30}]]);
  assert.deepEqual(second.actions,[['ack']]);
  assert.deepEqual(captured,[{id,body},{id,body}]);
});
