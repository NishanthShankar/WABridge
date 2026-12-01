import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { createDatabase } from '../db/client.js';
import { fireWebhook } from './webhook.listener.js';
import { createWebhooksService } from './webhooks.service.js';

type Database = ReturnType<typeof createDatabase>;

export interface ConnectionDown {
  /** Disconnect reason name, e.g. clientOutdated, loggedOut, timedOut */
  reason: string;
  code: number;
  /** When the connection was lost */
  since: Date;
  /** true: the number is no longer linked and somebody has to pair it again */
  needsPairing: boolean;
}

/**
 * Tell the client its WhatsApp number is not connected and is not coming back quickly:
 * connection.down, to catch-all webhooks with allEvents. Sent once per outage.
 */
export function announceConnectionDown(db: Database, logger: Logger, down: ConnectionDown): void {
  send(db, logger, {
    event: 'connection.down',
    eventId: randomUUID(),
    timestamp: new Date().toISOString(),
    reason: down.reason,
    code: down.code,
    since: down.since.toISOString(),
    needsPairing: down.needsPairing,
  });
}

/** The outage announced by connection.down is over: connection.restored. */
export function announceConnectionRestored(db: Database, logger: Logger, since: Date): void {
  send(db, logger, {
    event: 'connection.restored',
    eventId: randomUUID(),
    timestamp: new Date().toISOString(),
    downSince: since.toISOString(),
  });
}

function send(db: Database, logger: Logger, payload: { event: string } & Record<string, unknown>): void {
  try {
    for (const hook of createWebhooksService(db).getAllEvents())
      fireWebhook(hook, payload, logger);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, `${payload.event} not sent`);
  }
}
