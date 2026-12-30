const MAX_DELAY_SECONDS = 900;
const TIMEOUT_MS = 10_000;
const EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function destination(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    return url.href;
  } catch { return null; }
}

function validEvent(event) {
  return event && typeof event.id === 'string' && EVENT_ID.test(event.id) &&
    typeof event.receivedAt === 'string' && Number.isFinite(Date.parse(event.receivedAt)) &&
    typeof event.body === 'string';
}

function delay(attempts, retryAfter) {
  const attempt = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
  const backoff = 30 * 2 ** Math.min(5, attempt - 1);
  let requested = 0;
  if (retryAfter && /^\d+$/.test(retryAfter)) requested = Number(retryAfter);
  else if (retryAfter) {
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) requested = Math.ceil((date - Date.now()) / 1000);
  }
  return Math.min(MAX_DELAY_SECONDS, Math.max(backoff, requested));
}

function retry(message, logger, reason, status, retryAfter) {
  const delaySeconds = delay(message.attempts, retryAfter);
  message.retry({ delaySeconds });
  logger.warn({
    outcome: 'retry', eventId: validEvent(message.body) ? message.body.id : undefined,
    reason, status, attempt: message.attempts, delaySeconds
  });
}

async function deadLetter(message, env, logger, reason, status) {
  try { await env.DEAD_LETTER.send(message.body); }
  catch {
    retry(message, logger, 'dead_letter_unavailable', status);
    return;
  }
  message.ack();
  logger.warn({
    outcome: 'dead_letter', eventId: validEvent(message.body) ? message.body.id : undefined,
    reason, status, attempt: message.attempts
  });
}

async function deliver(message, env, url, fetcher, logger) {
  const event = message.body;
  if (!validEvent(event)) {
    await deadLetter(message, env, logger, 'invalid_event');
    return;
  }
  if (!url) {
    retry(message, logger, 'destination_not_configured');
    return;
  }
  let response;
  try {
    response = await fetcher(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', 'idempotency-key': event.id },
      body: event.body,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch {
    retry(message, logger, 'network_or_timeout');
    return;
  }
  // The receiver's response body is not needed; avoid reading or logging it.
  if (response.body) {
    try { void response.body.cancel().catch(() => {}); } catch { /* already closed */ }
  }
  const status = response.status;
  if (status >= 200 && status < 300) {
    message.ack();
    logger.info({ outcome: 'delivered', eventId: event.id, status, attempt: message.attempts });
  } else if (status === 408 || status === 425 || status === 429 || status >= 500 || status < 200) {
    retry(message, logger, 'retryable_response', status, response.headers.get('retry-after'));
  } else {
    await deadLetter(message, env, logger, 'permanent_response', status);
  }
}

// Each message is settled separately so retries don't repeat already-acked deliveries.
export async function deliverBatch(batch, env, { fetcher = fetch, logger = console } = {}) {
  const url = destination(env.DESTINATION_URL);
  for (const message of batch.messages) await deliver(message, env, url, fetcher, logger);
}
