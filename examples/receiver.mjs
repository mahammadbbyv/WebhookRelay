// In-memory receiver for synthetic local demo events only. Not a production endpoint.
const attempts = [];
const delivered = new Map();

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/state') {
      return Response.json({ attempts, delivered: [...delivered.values()] });
    }
    if (request.method !== 'POST' || path !== '/hooks') return new Response(null, { status: 404 });
    const key = request.headers.get('idempotency-key');
    if (!key) return new Response(null, { status: 400 });
    const raw = await request.text();
    let event;
    try { event = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }
    const attempt = attempts.filter(item => item.key === key).length + 1;
    const status = event.scenario === 'reject' ? 422 : event.scenario === 'retry' && attempt === 1 ? 503 : 204;
    attempts.push({ key, raw, status });
    if (status === 204 && !delivered.has(key)) delivered.set(key, { key, raw });
    return new Response(null, { status });
  }
};
