/**
 * Scheduled messages removed by POST /api/forget/phone or /group in the last while. A job that
 * was already running, or that slipped past the queue clean-up, then finds no row: it must
 * not tell the client its private message was "lost" when it was forgotten on purpose.
 */
const forgotten = new Map<string, number>();
const KEEP_MS = 60 * 60 * 1000;
const MAX = 10_000;

export function markForgotten(ids: Iterable<string>, now = Date.now()): void {
  for (const id of ids) forgotten.set(id, now);
  for (const [id, at] of forgotten) {
    if (forgotten.size <= MAX && now - at < KEEP_MS) break;
    forgotten.delete(id);
  }
}

export function wasForgotten(id: string, now = Date.now()): boolean {
  const at = forgotten.get(id);
  return at !== undefined && now - at < KEEP_MS;
}
