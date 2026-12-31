# WebhookRelay

[![CI](https://github.com/mahammadbbyv/WebhookRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/mahammadbbyv/WebhookRelay/actions/workflows/ci.yml)

Reliable asynchronous webhook delivery on Cloudflare Workers.

## How it works

```text
Sender -- signed POST --> Worker --> Durable Object --> Queue --> HTTPS receiver
                                        |               |            |
                                  replay check      retries       2xx: ack
                                  202 accepted         |
                                                  Dead-letter queue
```

- HMAC-SHA256 signatures over the timestamp and exact request bytes.
- Five-minute timestamp window, bounded streaming reads and JSON validation.
- A SQLite-backed Durable Object serializes identical signed requests and stores an acceptance marker only after the queue acknowledges the event.
- Stable event IDs for repeated signatures and an alarm that clears acceptance markers after the signature expires.
- Queue or storage failures return 503; no user-controlled forwarding URLs or committed secrets.
- Configured HTTPS destination, original payload and stable downstream idempotency key.
- Retry transient errors with bounded backoff; route permanent failures or exhausted retries to a dead-letter queue.
- Structured delivery logs without payloads, secrets or response bodies.

### Replay and delivery guarantees

A repeat of the same authenticated timestamp and exact body returns the original event ID without enqueuing again after the acceptance marker is persisted. A different signed timestamp or body identifies a different event. If a queue send succeeds but persisting its marker fails, a later retry may enqueue again with the **same ID**. Queue delivery itself is at-least-once: the receiver must handle the `Idempotency-Key` header to avoid repeated side effects. This is not an exactly-once delivery guarantee. The prototype is not deployed as a production service.

## Run tests

Requires Node.js 22.19 or later; tests use the built-in runner and Web APIs with in-memory queue/storage and simulated downstream HTTP boundaries. Tests include concurrent replay, storage restart, and queue and storage failures.

```sh
npm test
```

To verify the actual local Worker runtime, SQLite-backed Durable Object and queue (no external receiver or deployment):

```sh
npm ci
npx wrangler deploy --dry-run --outdir dist
npm run test:runtime
```

## Run the local demo

Try the complete flow without a Cloudflare account, credentials or an external receiver:

```sh
npm ci
npm run demo
```

The demo starts a disposable Miniflare runtime with the bundled Worker, Durable Object, queues and a synthetic HTTPS receiver. It sends three distinct signed events, repeats one request and rejects an invalid signature. The receiver returns `204` for a successful event, `503` once before succeeding, and `422` for a permanent failure. The demo checks that the retry retains the same idempotency key and payload, that the rejected event reaches the dead-letter queue, and that the duplicate is delivered only once. Allow about 35–55 seconds for the actual queue backoff. All requests stay inside the local runtime; the receiver uses in-memory state and is not a production implementation.

See [delivery walkthrough](docs/delivery-walkthrough.md) for the event life cycle and failure cases.

## Try locally with Cloudflare Wrangler

Install the locked development dependencies:

```sh
npm ci
```

Create a local `.dev.vars` file with a **local-only** secret:

```text
WEBHOOK_SECRET=replace-with-a-local-secret
DESTINATION_URL=https://your-owned-https-test-receiver.example/hooks
```

Replace the destination with an HTTPS endpoint you control and use synthetic event data only. The destination is operator-configured and redirects are never followed. Start the Worker with `npm run dev`, then send a signed message (Bash and OpenSSL):

```sh
body='{"event":"order.created","orderId":"demo-001"}'
timestamp=$(date +%s)
signature=$(printf '%s.%s' "$timestamp" "$body" |
  openssl dgst -sha256 -hmac 'replace-with-a-local-secret' -hex | awk '{print $NF}')
curl -i http://localhost:8787/webhooks \
  -H 'Content-Type: application/json' \
  -H "X-Webhook-Timestamp: $timestamp" \
  -H "X-Webhook-Signature: sha256=$signature" \
  --data-binary "$body"
```

Expect HTTP 202 with an event ID for valid signatures. Rerun just the `curl` command while the signature is still fresh; it should return the same ID without another enqueue. The queue consumer posts the original JSON to your configured endpoint with an `Idempotency-Key` header. A 2xx settles the message; 408, 425, 429, 5xx and network/timeout failures retry after 30, 60 and 120 seconds, subject to a bounded Retry-After (max 15 minutes). Other 3xx/4xx messages go to the DLQ immediately. Cloudflare also transfers exhausted retries to the DLQ (3 retries after initial attempt). Inspect the structured delivery logs; DLQ messages are not automatically replayed.

The request body limit is 64 KiB, with a separate 120 KiB limit on serialized queue messages to account for JSON escaping. Invalid signatures return 401; unsupported media types 415; malformed JSON 400; oversized requests 413.

See [architecture notes](docs/architecture.md) and [Cloudflare Queues documentation](https://developers.cloudflare.com/queues/get-started/) for details. No live deployment is included.
