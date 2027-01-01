# Delivery walkthrough

The goal is to acknowledge a trusted webhook quickly without tying the sender's request to the receiver's availability. Run `npm ci` and `npm run demo` from the repository root to observe the complete flow locally.

| Scenario | Intake | Downstream result |
|---|---|---|
| Valid new request | 202, ID assigned | Receiver returns 204; queue message is acknowledged |
| Exact signed request repeated | 202, same ID | No second enqueue after acceptance has been stored |
| Bad signature | 401 | Never enqueued |
| Temporary receiver failure | 202 | Receiver returns 503; queue retries after 30 seconds, using the same ID and raw JSON |
| Permanent receiver failure | 202 | Receiver returns 422; original envelope goes to the dead-letter queue |

## Follow the code

1. `src/index.mjs`: validates headers, timestamp, size and exact bytes using HMAC-SHA256 before parsing JSON. It derives the stable event ID and routes the request to the per-signature Durable Object.
2. `src/intake-gate.mjs`: serializes competing requests for the same signature, writes to the queue, then persists the acceptance marker. A failed queue send is not acknowledged.
3. `src/delivery.mjs`: posts the original JSON to an operator-configured HTTPS receiver, adds the event ID as `Idempotency-Key`, and settles each queue message independently.
4. `examples/receiver.mjs`: a deliberately simple in-memory receiver used solely to demonstrate status codes, repeat attempts and idempotency keys. `examples/local-demo.mjs` runs assertions against actual local queue deliveries.

## Tradeoffs and limits

- HTTP 202 means the event has been accepted for asynchronous delivery, not that the receiver processed it.
- A signature retry is deduplicated only within its timestamp window. A newly signed timestamp is a different event.
- Queue acceptance and Durable Object storage are not a single atomic transaction. If storage fails after enqueueing, a retry can enqueue again with the same ID. Receivers need durable deduplication, ideally in the same transaction as their side effects.
- Retries are bounded; a dead-letter queue preserves failed events for operator investigation rather than silently discarding them. Replay tooling, delivery metrics, persistent receiver storage and live deployment are outside this demo.
- The demo exercises real local Worker, queue and Durable Object behavior. It does not establish a production throughput or availability claim.
