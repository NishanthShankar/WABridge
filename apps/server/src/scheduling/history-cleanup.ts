import { and, inArray, isNull, lt, or } from 'drizzle-orm';
import type { createDatabase } from '../db/client.js';
import { scheduledMessages } from '../db/schema.js';

type Database = ReturnType<typeof createDatabase>;

/** States a message never leaves: nothing more will happen to it. */
export const FINISHED_STATES = [
  'sent',
  'delivered',
  'failed',
  'cancelled',
] as const;

/**
 * Delete finished messages (their text and who they went to) older than retentionDays.
 *
 * Age is counted from when the message finished: sent, else failed, else last changed (a
 * cancelled message, or one that failed before any send was tried). Pending messages are
 * never touched: they are still to be sent. retentionDays 0 keeps everything.
 *
 * @returns how many were deleted
 */
export function deleteOldMessages(
  db: Database,
  retentionDays: number,
  now = Date.now(),
): number {
  if (!retentionDays || retentionDays <= 0) return 0;
  const cutoff = new Date(now - retentionDays * 86_400_000);
  const m = scheduledMessages;
  return db
    .delete(m)
    .where(
      and(
        inArray(m.status, [...FINISHED_STATES]),
        or(
          lt(m.sentAt, cutoff),
          and(
            isNull(m.sentAt),
            or(
              lt(m.failedAt, cutoff),
              and(isNull(m.failedAt), lt(m.updatedAt, cutoff)),
            ),
          ),
        ),
      ),
    )
    .run().changes;
}
