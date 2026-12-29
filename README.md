# WebhookRelay

[![CI](https://github.com/mahammadbbyv/WebhookRelay/actions/workflows/ci.yml/badge.svg)](https://github.com/mahammadbbyv/WebhookRelay/actions/workflows/ci.yml)

A Cloudflare Workers portfolio project exploring reliable asynchronous webhook delivery.

## Milestone 1 — authenticated intake

```text
Sender -- signed POST --> Worker -- validated event --> Cloudflare Queue
                             |
                        202 accepted
                  (only after queue send succeeds)
```

- HMAC-SHA256 signatures over the timestamp and exact request bytes.
- Five-minute timestamp window, bounded streaming reads and JSON validation.
- Queue acknowledgement before accepting a request; upstream failures return 503.
- Generated event IDs and a basic liveness endpoint.
- No user-controlled forwarding URLs or committed secrets.

This is an **intake-only milestone**, not a production delivery service. The queue consumer, retry/dead-letter handling, idempotency, authentication management and dashboard are future work. A timestamp window alone does not prevent replay.

## Run tests

Requires Node.js 22.19 or later; tests use the built-in runner and Web APIs with an in-memory queue boundary.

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
```

Start the Worker with `npm run dev`, then send a signed message (Bash and OpenSSL):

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

Expect HTTP 202 with an event ID for valid signatures. The local queue has no delivery consumer yet.

The request body limit is 64 KiB, with a separate 120 KiB limit on serialized queue messages to account for JSON escaping. Invalid signatures return 401; unsupported media types 415; malformed JSON 400; oversized requests 413.

See [architecture notes](docs/architecture.md) and [Cloudflare Queues documentation](https://developers.cloudflare.com/queues/get-started/) for details. No live deployment is included in this milestone.
