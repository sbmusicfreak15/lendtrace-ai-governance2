// Limits for callers who have not shown a valid credential, on endpoints that must stay cheap and must answer even when
// the database does not. Kept in memory, so each running instance counts for itself: this bounds the load one address can
// cause, it is not an exact quota. Limits that must hold across instances use lt.rate_limit_hit (server/store.js).
const MAX_ENTRIES = 5000;

export function memoryLimit({ limit, windowMs }) {
  const seen = new Map(); // key -> { until, hits }
  const entry = (key, now) => {
    let e = seen.get(key);
    if (!e || e.until <= now) {
      if (seen.size >= MAX_ENTRIES) for (const [k, v] of seen) { if (v.until <= now || seen.size >= MAX_ENTRIES) seen.delete(k); else break; }
      e = { until: now + windowMs, hits: 0 }; seen.delete(key); seen.set(key, e); // oldest first
    }
    return e;
  };
  return {
    /** Counts one call. Returns 0 when allowed, or the seconds to wait. */
    hit(key, now = Date.now()) { const e = entry(key, now); e.hits++; return e.hits <= limit ? 0 : Math.max(1, Math.ceil((e.until - now) / 1000)); },
    /** Seconds to wait if the key is already over its limit, without counting. */
    waiting(key, now = Date.now()) { const e = seen.get(key); return e && e.until > now && e.hits >= limit ? Math.max(1, Math.ceil((e.until - now) / 1000)) : 0; },
  };
}
