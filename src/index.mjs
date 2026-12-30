import { deliverBatch } from './delivery.mjs';

const MAX_BYTES = 64 * 1024;
const MAX_AGE_SECONDS = 300;
const encoder = new TextEncoder();

function json(status, value, headers = {}) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

async function readBounded(request) {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function verify(secret, timestamp, raw, signature) {
  const prefix = encoder.encode(timestamp + '.');
  const signed = new Uint8Array(prefix.length + raw.length);
  signed.set(prefix);
  signed.set(raw, prefix.length);
  const bytes = Uint8Array.from(signature.slice(7).match(/../g), hex => parseInt(hex, 16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, bytes, signed);
}

export default {
  async queue(batch, env) { await deliverBatch(batch, env); },
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') return json(200, { status: 'ok' });
    if (path !== '/webhooks') return json(404, { error: 'not_found' });
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    if (!env.WEBHOOK_SECRET || !env.EVENTS) return json(503, { error: 'service_not_ready' });

    const contentType = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') return json(415, { error: 'unsupported_media_type' });

    const timestamp = request.headers.get('x-webhook-timestamp') ?? '';
    const signature = request.headers.get('x-webhook-signature') ?? '';
    if (!/^\d{1,12}$/.test(timestamp) || !/^sha256=[0-9a-f]{64}$/.test(signature) ||
      Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_AGE_SECONDS) {
      return json(401, { error: 'invalid_signature' });
    }

    let raw;
    try { raw = await readBounded(request); }
    catch { return json(400, { error: 'invalid_body' }); }
    if (raw === null) return json(413, { error: 'payload_too_large' });
    if (!(await verify(env.WEBHOOK_SECRET, timestamp, raw, signature))) {
      return json(401, { error: 'invalid_signature' });
    }

    let body;
    try {
      body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
      JSON.parse(body);
    } catch { return json(400, { error: 'invalid_json' }); }

    const event = { id: crypto.randomUUID(), receivedAt: new Date().toISOString(), body };
    // Queue serialization can expand quotes, backslashes and whitespace. Keep
    // the serialized message safely below Cloudflare's 128 KiB limit.
    if (encoder.encode(JSON.stringify(event)).byteLength > 120 * 1024) {
      return json(413, { error: 'payload_too_large' });
    }
    try { await env.EVENTS.send(event); }
    catch { return json(503, { error: 'queue_unavailable' }); }
    return json(202, { id: event.id, status: 'accepted' });
  }
};
