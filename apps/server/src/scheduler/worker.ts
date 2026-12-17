import { Worker } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AppConfig } from '../config/schema.js';
import type { AppContext } from '../context.js';
import {
  contacts,
  groups,
  recurringRules,
  scheduledMessages,
} from '../db/schema.js';
import { deleteOldMessages } from '../scheduling/history-cleanup.js';
import { buildMessagePayload } from './message-payload.js';
import { sendStored } from './send-stored.js';
import { errorMessage } from '../net/safe-fetch.js';
import pino, { type Logger } from 'pino';
import { privateContext } from '../db/private.js';
import { wasForgotten } from '../privacy/forgotten-ids.js';
import { privatePollFields } from '../polls/private-poll.js';
import { getPoll } from '../polls/polls.js';
import {
  notifyLostMessage,
  notifyMessageStatus,
  scrubSent,
  sweepPrivateMessages,
} from './private-callbacks.js';

/**
 * The context a job runs in. A job queued by a private request carries private: true and
 * runs against the account's private database: after a restart that database is empty, so
 * the job finds no message and does nothing.
 */
export function contextFor(
  resolveContext: (jobData: Record<string, unknown>) => AppContext | null,
  jobData: Record<string, unknown>,
): AppContext | null {
  const ctx = resolveContext(jobData);
  if (!ctx || !jobData.private) return ctx;
  try {
    return privateContext(ctx);
  } catch {
    return null;
  }
}

/**
 * Create the BullMQ worker that processes message send jobs.
 *
 * Handles job types:
 * - 'send': One-time message send (from scheduling API)
 * - 'recurring-send': Recurring rule fire (from BullMQ job scheduler)
 * - 'cleanup': Message history cleanup (daily at 3 AM)
 *
 * Uses resolveContext to get the right db/broadcast/socket per job.
 * In single-tenant mode, this always returns the singleton.
 * In multi-tenant mode, it resolves the tenant from job data.
 *
 * CRITICAL: Worker connection uses maxRetriesPerRequest: null to avoid
 * MaxRetriesPerRequestError during blocking Redis commands (BRPOPLPUSH).
 *
 * Concurrency: 1 (sequential sends for rate limiting)
 * Limiter: max 1 job per 2 seconds (minimum gap between sends)
 */
export function createMessageWorker(
  config: AppConfig,
  resolveContext: (jobData: Record<string, unknown>) => AppContext | null,
  logger: Logger = pino({ level: 'silent' }),
  /** Every account, for jobs that are about all of them (cleanup). Absent: resolveContext({}) */
  allContexts?: () => AppContext[],
): Worker {
  // Build worker connection directly -- must have maxRetriesPerRequest: null
  const connection = {
    host: config.valkey.host,
    port: config.valkey.port,
    password: config.valkey.password,
    maxRetriesPerRequest: null as null,
  };

  const worker = new Worker(
    'message-send',
    async (job) => {
      if (job.name === 'send') {
        const ctx = contextFor(
          resolveContext,
          job.data as Record<string, unknown>,
        );
        if (!ctx) return; // Context not found (e.g., tenant deleted)
        await processSendJob(
          ctx,
          config,
          job.data.scheduledMessageId as string,
          logger,
        );
      } else if (job.name === 'recurring-send') {
        const ctx = resolveContext(job.data as Record<string, unknown>);
        if (!ctx) return;
        await processRecurringSendJob(
          ctx,
          config,
          job.data.recurringRuleId as string,
        );
      } else if (job.name === 'cleanup') {
        // The daily job names no account: it is for every one of them
        const data = job.data as Record<string, unknown>;
        const targets = data.tenantId
          ? [resolveContext(data)]
          : (allContexts?.() ?? [resolveContext(data)]);
        let deleted = 0;
        let accounts = 0;
        for (const ctx of targets) {
          if (!ctx) continue;
          accounts++;
          try {
            deleted += processCleanupJob(ctx, config);
          } catch (err) {
            logger.error(
              { tenant: ctx.tenantId, err: (err as Error).name },
              'Message history cleanup failed for an account',
            );
          }
        }
        logger.info({ accounts, deleted }, 'Message history cleanup done');
      }
    },
    {
      connection,
      concurrency: 1,
      limiter: {
        max: 1,
        duration: 2000,
      },
    },
  );

  // Handle failed jobs: update SQLite status
  worker.on('failed', (job, error) => {
    if (!job) return;

    const messageId = job.data?.scheduledMessageId as string | undefined;
    if (!messageId) return;

    const ctx = contextFor(resolveContext, job.data as Record<string, unknown>);
    if (!ctx) return;

    try {
      const now = new Date();
      const failed = ctx.db
        .update(scheduledMessages)
        .set({
          status: 'failed',
          failedAt: now,
          failureReason: errorMessage(error),
          attempts: (job.attemptsMade ?? 0) + 1,
          updatedAt: now,
        })
        .where(eq(scheduledMessages.id, messageId))
        .returning()
        .get();
      if (ctx.private && failed)
        notifyMessageStatus(ctx.db, logger, failed, {
          status: 'failed',
          reason: errorMessage(error),
        });

      ctx.broadcast({
        type: 'message:failed',
        data: {
          messageId,
          status: 'failed',
          reason: error.message,
          at: now.toISOString(),
        },
      });
    } catch {
      // Best-effort status update
    }
  });

  return worker;
}

/**
 * Process a 'send' job: read message from SQLite, send via Baileys, update status.
 */
export async function processSendJob(
  ctx: AppContext,
  config: AppConfig,
  scheduledMessageId: string,
  logger: Logger,
): Promise<void> {
  const { db, broadcast, rateLimiter, getSocket } = ctx;

  // Read the current message from SQLite (source of truth)
  const msg = db
    .select()
    .from(scheduledMessages)
    .where(eq(scheduledMessages.id, scheduledMessageId))
    .get();

  if (!msg) {
    // A private message that is no longer in memory: the server restarted since it was
    // queued. It cannot be sent; tell the client which one, so it can send it again.
    if (ctx.private && !wasForgotten(scheduledMessageId))
      notifyLostMessage(db, logger, scheduledMessageId);
    return;
  }
  if (msg.status === 'cancelled') return;

  // Check daily cap before sending (second layer of enforcement)
  const { allowed, sentToday, dailyCap } = rateLimiter.canSend();
  if (!allowed) {
    const now = new Date();
    const capped = db
      .update(scheduledMessages)
      .set({
        status: 'failed',
        failedAt: now,
        failureReason: `Daily message cap reached (${sentToday}/${dailyCap})`,
        updatedAt: now,
      })
      .where(eq(scheduledMessages.id, msg.id))
      .returning()
      .get();
    if (ctx.private && capped)
      notifyMessageStatus(db, logger, capped, {
        status: 'failed',
        reason: capped.failureReason ?? undefined,
      });

    broadcast({
      type: 'message:failed',
      data: {
        messageId: msg.id,
        status: 'failed',
        reason: `Daily message cap reached (${sentToday}/${dailyCap})`,
        at: now.toISOString(),
      },
    });

    rateLimiter.checkAndWarn();
    return;
  }

  // Resolve JID: group messages use groupId directly, individual messages look up contact
  let jid: string;
  if (msg.groupId) {
    jid = msg.groupId; // Already a JID like 120363123456@g.us
  } else if (msg.contactId) {
    const contact = db
      .select()
      .from(contacts)
      .where(eq(contacts.id, msg.contactId))
      .get();

    if (!contact) {
      throw new Error(`Contact ${msg.contactId} not found`);
    }
    jid = contact.phone.replace('+', '') + '@s.whatsapp.net';
  } else {
    throw new Error('Message has neither contactId nor groupId');
  }

  // Get WhatsApp socket
  const sock = getSocket();
  if (!sock) {
    throw new Error('WhatsApp not connected');
  }

  // Send it: text, media, or one of the kinds stored as JSON in content (poll, event, ...)
  const sentId = await sendStored(sock, db, jid, msg);

  // Update SQLite with success
  const now = new Date();
  const sentRow = db
    .update(scheduledMessages)
    .set({
      status: 'sent',
      whatsappMessageId: sentId,
      sentAt: now,
      attempts: msg.attempts + 1,
      updatedAt: now,
    })
    .where(eq(scheduledMessages.id, msg.id))
    .returning()
    .get();
  if (ctx.private && sentRow) {
    // It is out: forget what it said, tell the client, and drop what is a day old
    scrubSent(db, msg.id);
    // A private poll: extensions may have something to tell the client about it
    const poll = msg.mediaType === 'poll' && sentId ? getPoll(db, sentId) : null;
    notifyMessageStatus(db, logger, sentRow, {
      status: 'sent',
      ...(poll ? { extra: privatePollFields(poll) } : {}),
    });
    sweepPrivateMessages(db);
  }

  broadcast({
    type: 'message:sent',
    data: {
      messageId: msg.id,
      status: 'sent',
      at: now.toISOString(),
    },
  });

  rateLimiter.checkAndWarn();

  // Random delay between sends (2-8 seconds) for human-like behavior
  const minDelay = config.rate_limit.min_delay_ms;
  const maxDelay = config.rate_limit.max_delay_ms;
  const delay = minDelay + Math.random() * (maxDelay - minDelay);
  await new Promise((resolve) => setTimeout(resolve, delay));
}

/**
 * Process a 'recurring-send' job: load rule, create message record, send via Baileys.
 */
async function processRecurringSendJob(
  ctx: AppContext,
  config: AppConfig,
  recurringRuleId: string,
): Promise<void> {
  const { db, broadcast, rateLimiter, getSocket } = ctx;

  // Load the recurring rule from SQLite
  const rule = db
    .select()
    .from(recurringRules)
    .where(eq(recurringRules.id, recurringRuleId))
    .get();

  if (!rule) return;
  if (!rule.enabled) return;

  // Check if maxOccurrences reached
  if (rule.maxOccurrences && rule.occurrenceCount >= rule.maxOccurrences) {
    db.update(recurringRules)
      .set({ enabled: false, updatedAt: new Date() })
      .where(eq(recurringRules.id, recurringRuleId))
      .run();
    return;
  }

  // Check daily cap before sending
  const { allowed, sentToday, dailyCap } = rateLimiter.canSend();
  if (!allowed) {
    const now = new Date();
    const msgId = crypto.randomUUID();

    db.insert(scheduledMessages)
      .values({
        id: msgId,
        contactId: rule.contactId,
        recurringRuleId: rule.id,
        content: rule.content,
        scheduledAt: now,
        status: 'failed',
        failedAt: now,
        failureReason: `Daily message cap reached (${sentToday}/${dailyCap})`,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    broadcast({
      type: 'message:failed',
      data: {
        messageId: msgId,
        recurringRuleId: rule.id,
        status: 'failed',
        reason: `Daily message cap reached (${sentToday}/${dailyCap})`,
        at: now.toISOString(),
      },
    });

    rateLimiter.checkAndWarn();
    return;
  }

  // Get contact
  const contact = db
    .select()
    .from(contacts)
    .where(eq(contacts.id, rule.contactId))
    .get();

  if (!contact) return;

  // Get WhatsApp socket
  const sock = getSocket();
  if (!sock) {
    throw new Error('WhatsApp not connected');
  }

  // Create a scheduled message record for this occurrence
  const now = new Date();
  const msgId = crypto.randomUUID();

  db.insert(scheduledMessages)
    .values({
      id: msgId,
      contactId: rule.contactId,
      recurringRuleId: rule.id,
      content: rule.content,
      scheduledAt: now,
      status: 'pending',
      mediaUrl: rule.mediaUrl,
      mediaType: rule.mediaType,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  // Build JID from phone number
  const jid = contact.phone.replace('+', '') + '@s.whatsapp.net';

  // Send message via Baileys (with optional media)
  const payload = buildMessagePayload(
    rule.content,
    rule.mediaUrl,
    rule.mediaType,
  );
  const result = await sock.sendMessage(jid, payload);

  // Update the scheduled message record
  db.update(scheduledMessages)
    .set({
      status: 'sent',
      whatsappMessageId: result?.key?.id ?? null,
      sentAt: now,
      attempts: 1,
      updatedAt: now,
    })
    .where(eq(scheduledMessages.id, msgId))
    .run();

  // Update the recurring rule
  db.update(recurringRules)
    .set({
      occurrenceCount: rule.occurrenceCount + 1,
      lastFiredAt: now,
      updatedAt: now,
    })
    .where(eq(recurringRules.id, recurringRuleId))
    .run();

  broadcast({
    type: 'message:sent',
    data: {
      messageId: msgId,
      recurringRuleId: rule.id,
      status: 'sent',
      at: now.toISOString(),
    },
  });

  rateLimiter.checkAndWarn();

  // Random delay between sends (2-8 seconds)
  const minDelay = config.rate_limit.min_delay_ms;
  const maxDelay = config.rate_limit.max_delay_ms;
  const delay = minDelay + Math.random() * (maxDelay - minDelay);
  await new Promise((resolve) => setTimeout(resolve, delay));
}

/**
 * Process a 'cleanup' job for one account: delete finished messages past the retention period
 * (scheduling.retention_days). See scheduling/history-cleanup.ts.
 */
function processCleanupJob(ctx: AppContext, config: AppConfig): number {
  return deleteOldMessages(ctx.db, config.scheduling.retention_days);
}
