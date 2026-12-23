// Magpie's session route is a compact view. On current hosts the request
// ledger, filtered by our unique session, supplies queued_ms. Never subtract
// TTFT, elapsed poll intervals, or another request's wait.
const valid = (ms, total) => Number.isSafeInteger(ms) && ms >= 0 && ms <= total;

export async function readQueueMs({ baseUrl, sessionId, durationMs, fetchImpl }) {
  if (!sessionId || !Number.isFinite(durationMs) || durationMs < 0) return null;
  const signal = AbortSignal.timeout(1800);
  async function get(path) {
    try {
      const response = await fetchImpl(baseUrl + '/v1/magpie/' + path, {
        headers: { accept: 'application/json' }, redirect: 'error', signal,
      });
      if (!response.ok) { await response.body?.cancel(); return null; }
      return await response.json();
    } catch { return null; }
  }
  const id = encodeURIComponent(sessionId);
  const doc = await get('route?session=' + id);
  const route = doc?.session === sessionId ? doc.route : null;
  if (route?.done && valid(route.queued, durationMs)) return route.queued;
  const routeId = Number.isSafeInteger(route?.id) && route.id > 0 ? route.id : null;
  const path = 'usage/requests?period=last:1h&limit=8&q=' + id + (routeId ? '&route=' + routeId : '');
  // The stream can finish just before the gateway commits the usage row.
  for (const delay of [0, 100, 300]) {
    if (signal.aborted) break;
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const page = await get(path);
    if (!Array.isArray(page?.rows)) break;
    const rows = page.rows.filter(row => row?.session === sessionId && !row.kind &&
      (!routeId || row.route_id == null || row.route_id === routeId) &&
      (row.status == null || (row.status >= 200 && row.status < 300)));
    if (!rows.length) continue;
    const ms = rows[0].queued_ms;
    return rows.length === 1 && valid(ms, durationMs) ? ms : null;
  }
  return null;
}
