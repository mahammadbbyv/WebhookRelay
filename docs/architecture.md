# Architecture

WebhookRelay is an incremental Cloudflare Workers portfolio project for reliable asynchronous webhook delivery.

## First milestone: authenticated intake
- POST /webhooks accepts JSON signed as HMAC-SHA256 of ASCII timestamp, dot, and exact raw body bytes.
- Require a Unix seconds timestamp within five minutes and reject malformed signatures, non-JSON bodies, and payloads above 64 KiB, including streamed bodies.
- Enqueue an event with a generated identifier, received timestamp and the original JSON text. Return 202 only after the queue acknowledges the send.
- Return 503 on queue failure. No secrets or payload contents in error responses.
- GET /health is a basic liveness check, not a queue health probe.
- Use Cloudflare Queues rather than synchronous outgoing delivery. Do not accept caller-selected destination URLs. A configured HTTPS destination is read only from the Worker environment.

## Second milestone: delivery policy
- Deliver each queue message independently using its raw JSON and a stable Idempotency-Key header. Receivers must implement their own deduplication; a stable key is not exactly-once delivery.
- Use manual redirect handling and a ten-second outbound timeout. Never accept destinations from event payloads.
- Acknowledge 2xx; retry 408, 425, 429, 5xx and network failures with exponential delay (30s base, capped at 900s), respecting a larger bounded Retry-After.
- Dead-letter other 3xx/4xx and malformed event envelopes. Acknowledge only after the DLQ send succeeds; retry if it fails. Cloudflare moves exhausted retries into the same DLQ with the original message body. Configure three retries after the initial attempt.
- Log only event identity, outcome, attempts, reason and status. No request or response content or destination credentials.

## Verification
Node's built-in test runner exercises the Worker fetch entry point using Web APIs and an in-memory queue boundary. Cloudflare-compatible local runtime testing is a separate step. Tests additionally cover the real consumer entry point, mocked HTTP responses, and an intake-to-delivery round trip. The Cloudflare retry/DLQ configuration is validated by Wrangler dry-run, not a deployed queue.
