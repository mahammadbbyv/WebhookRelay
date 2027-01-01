import { IntakeGate } from '../src/index.mjs';

// Model the Durable Object's persistent storage and event serialization at
// the platform boundary. The gate itself is real production code.
export function mockIntakeGate(env) {
  const stores = new Map(), objects = new Map();
  let storageError = false, lookups = 0;
  const namespace = {
    idFromName(name) { lookups++; return name; },
    get(name) {
      if (!stores.has(name)) stores.set(name, { data: new Map(), alarmAt: null });
      const state = stores.get(name);
      if (!objects.has(name)) {
        let tail = Promise.resolve();
        const ctx = {
          storage: {
            async get(key) { return state.data.get(key); },
            async put(key, value) {
              if (storageError) throw new Error('storage secret detail');
              state.data.set(key, value);
            },
            async setAlarm(time) { state.alarmAt = time; },
            async deleteAll() { state.data.clear(); state.alarmAt = null; }
          },
          blockConcurrencyWhile(fn) {
            const result = tail.then(fn);
            tail = result.catch(() => {});
            return result;
          }
        };
        objects.set(name, new IntakeGate(ctx, env));
      }
      return { fetch: (...args) => objects.get(name).fetch(new Request(...args)) };
    }
  };
  return { namespace, stores, objects,
    restart() { objects.clear(); },
    setStorageError(value) { storageError = value; },
    lookups: () => lookups };
}
