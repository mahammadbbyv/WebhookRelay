const CLEANUP_GRACE_MS = 60_000;

function json(status, value) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
}

// The namespace routes each verified signature to its own object. Use a
// durable acceptance marker, not a reservation: the queue must acknowledge
// before the marker can be written.
export class IntakeGate {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    try {
      const { event, expiresAt } = await request.json();
      return await this.ctx.blockConcurrencyWhile(async () => {
        if (Date.now() >= expiresAt) return json(401, { error: 'invalid_signature' });
        try {
          const accepted = await this.ctx.storage.get('accepted');
          if (!accepted) {
            // Schedule cleanup before enqueueing. An interruption after send
            // but before put may produce another queue message with the same ID.
            await this.ctx.storage.setAlarm(expiresAt + CLEANUP_GRACE_MS);
            await this.env.EVENTS.send(event);
            await this.ctx.storage.put('accepted', true);
          }
          return json(202, { id: event.id, status: 'accepted' });
        } catch {
          return json(503, { error: 'queue_or_storage_unavailable' });
        }
      });
    } catch {
      return json(503, { error: 'gate_unavailable' });
    }
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
