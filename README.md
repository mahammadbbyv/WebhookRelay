# WebhookRelay

[![CI](https://github.com/mahammadbbyv/WebhookRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/mahammadbbyv/WebhookRelay/actions/workflows/ci.yml)

A Cloudflare Workers portfolio project exploring reliable asynchronous webhook delivery.

## How it works

```text
Sender -- signed POST --> Worker --> Cloudflare Queue --> HTTPS receiver
                             |              |              |
                        202 accepted      retries       2xx: ack
                                             |
                                      Dead-letter queue
```

- HMAC-SHA256 signatures over the timestamp and exact request bytes.
- Five-minute timestamp window, bounded streaming reads and JSON validation.
- Queue acknowledgement before accepting a request; upstream failures return 503.
- Generated event IDs and a basic liveness endpoint.
- No user-controlled forwarding URLs or committed secrets.

- Configured HTTPS destination, original payload and stable downstream idempotency key.
- Retry transient errors with bounded backoff; route permanent failures or exhausted retries to a dead-letter queue.
- Structured delivery logs without payloads, secrets or response bodies.

This is a delivery prototype, not a deployed production service. Queues are at-least-once: receivers must deduplicate using the idempotency key, and the intake timestamp window alone does not prevent replay. Durable intake deduplication, replay tooling, and a dashboard are future work.

## Run tests

Requires Node.js 22.19 or later; tests use the built-in runner and Web APIs with an in-memory queue and simulated downstream HTTP boundaries, including an intake-to-retry-to-delivery scenario.

```sh
npm test
```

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

Expect HTTP 202 with an event ID for valid signatures. The queue consumer posts the original JSON to your configured endpoint with an `Idempotency-Key` header. A 2xx settles the message; 408, 425, 429, 5xx and network/timeout failures retry after 30, 60 and 120 seconds, subject to a bounded Retry-After (max 15 minutes). Other 3xx/4xx messages go to the DLQ immediately. Cloudflare also transfers exhausted retries to the DLQ (3 retries after initial attempt). Inspect the structured delivery logs; DLQ messages are not automatically replayed.

The request body limit is 64 KiB, with a separate 120 KiB limit on serialized queue messages to account for JSON escaping. Invalid signatures return 401; unsupported media types 415; malformed JSON 400; oversized requests 413.

See [architecture notes](docs/architecture.md) and [Cloudflare Queues documentation](https://developers.cloudflare.com/queues/get-started/) for details. No live deployment is included in this milestone.
