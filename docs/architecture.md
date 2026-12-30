# Architecture

WebhookRelay uses Cloudflare Workers, Durable Objects and Queues to relay signed webhooks asynchronously.

## Authenticated intake
- POST /webhooks accepts JSON signed as HMAC-SHA256 of ASCII timestamp, dot, and exact raw body bytes.
- Require a Unix seconds timestamp within five minutes and reject malformed signatures, non-JSON bodies, and payloads above 64 KiB, including streamed bodies.
- Derive a deterministic UUIDv8 and a Durable Object name from the SHA-256 hash of the verified signature. The original signature is not used as the public event ID.
- Return 503 on queue or replay storage failure. No secrets or payload contents in error responses.
- GET /health is a basic liveness check, not a queue health probe.
- Use Cloudflare Queues rather than synchronous outgoing delivery. Do not accept caller-selected destination URLs. A configured HTTPS destination is read only from the Worker environment.

## Replay protection
- Route each verified signature to its own SQLite-backed Durable Object. Serialize requests for that signature, including the queue send.
- Reject requests that have expired while waiting for their object. The first successful send persists an acceptance marker and returns 202; subsequent identical requests get the same 202 and ID without another send.
- Schedule an alarm before enqueueing to remove the marker after the last valid second plus a 60-second grace period. No payload is stored in the object.
- Do not mark an event accepted before queue acknowledgement. An interruption after the queue accepts the send but before persisting its marker can enqueue a duplicate on retry; its ID stays the same. A fresh timestamp creates a new event. Receiver deduplication is still required.
- A per-signature object limits serialization to identical requests, rather than holding a global lock across queue I/O.

## Delivery policy
- Deliver each queue message independently using its raw JSON and a stable Idempotency-Key header. Receivers must implement their own deduplication; a stable key is not exactly-once delivery.
- Use manual redirect handling and a ten-second outbound timeout. Never accept destinations from event payloads.
- Acknowledge 2xx; retry 408, 425, 429, 5xx and network failures with exponential delay (30s base, capped at 900s), respecting a larger bounded Retry-After.
- Dead-letter other 3xx/4xx and malformed event envelopes. Acknowledge only after the DLQ send succeeds; retry if it fails. Cloudflare moves exhausted retries into the same DLQ with the original message body. Configure three retries after the initial attempt.
- Log only event identity, outcome, attempts, reason and status. No request or response content or destination credentials.

## Verification
Node's built-in test runner exercises the Worker fetch and queue entry points using in-memory platform boundaries, including persisted acceptance across object restart and failure between enqueue and storage. The runtime smoke test uses Miniflare with the bundled Worker, an actual local SQLite-backed Durable Object and a local queue consumer. Wrangler dry-run checks configuration; neither test deploys to Cloudflare or proves live production delivery.
