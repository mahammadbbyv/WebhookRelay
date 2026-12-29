# Architecture

WebhookRelay is an incremental Cloudflare Workers portfolio project for reliable asynchronous webhook delivery.

## First milestone: authenticated intake
- POST /webhooks accepts JSON signed as HMAC-SHA256 of ASCII timestamp, dot, and exact raw body bytes.
- Require a Unix seconds timestamp within five minutes and reject malformed signatures, non-JSON bodies, and payloads above 64 KiB, including streamed bodies.
- Enqueue an event with a generated identifier, received timestamp and the original JSON text. Return 202 only after the queue acknowledges the send.
- Return 503 on queue failure. No secrets or payload contents in error responses.
- GET /health is a basic liveness check, not a queue health probe.
- Use Cloudflare Queues rather than synchronous outgoing delivery. Do not accept caller-selected destination URLs. Later milestones will add configured destinations, consumer retries, dead-letter handling, idempotency and observability.

## Verification
Node's built-in test runner exercises the Worker fetch entry point using Web APIs and an in-memory queue boundary. Cloudflare-compatible local runtime testing is a separate step.
