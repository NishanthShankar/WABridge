import type { Queue } from 'bullmq';
import { and, eq, inArray, like, or } from 'drizzle-orm';
import type { Logger } from 'pino';
import { forgetChatState } from '../chats/chat-state.js';
import type { AppContext } from '../context.js';
import type { createDatabase } from '../db/client.js';
import { diskDbOf, holdsOwnRows, peekPrivateDb } from '../db/private.js';
import {
  events,
  chatActivity,
  chatListChats,
  contactLabels,
  contacts,
  eventResponses,
  groups,
  pollVotes,
  polls,
  recurringRules,
  scheduledMessages,
  webhooks,
} from '../db/schema.js';
import { forgetRecentMessages } from '../messages/recent-messages.js';
import { forgetHeldVotes } from '../polls/stealth-inbox.js';
import {
  type ForgetContext,
  type ForgetCounts,
  type ForgetPerson,
  forgetHooks,
} from './forget-hooks.js';
import { markForgotten } from './forgotten-ids.js';

type Database = ReturnType<typeof createDatabase>;

/**
 * Forget one person, or one group chat, on one account: everything the bridge keeps about
 * them, in the account's database on disk, its in-memory private database, the message
 * queue, the in-memory stores, the WhatsApp login (and the copies of dropped logins), and
 * every extension (through its forget hook).
 *
 * The answer counts what was removed, by kind. Asking again answers with zeros.
 *
 * Not reached from here: logs (kept at most 7 days, scrubbed of numbers since this was
 * added), copies of the database (kept at most 7 days), and what is on WhatsApp's servers
 * and on the person's own phone.
 */
export interface ForgetResult {
  /** Core kinds, each a count */
  removed: Record<string, number>;
  /** Each extension's own counts, under its package name */
  extensions: Record<string, ForgetCounts>;
  /** Everything removed, added up */
  total: number;
  /** Queue jobs being sent at this very moment: they could not be removed */
  busyJobs: number;
}

/** Digits of a phone number: "+91 98123-45678" -> "919812345678". null if it isn't one. */
export function phoneDigits(input: string): string | null {
  const digits = input.trim().replace(/[\s()+-]/g, '');
  return /^\d{6,15}$/.test(digits) ? digits : null;
}

function dbsOf(ctx: AppContext): { disk: Database; dbs: Database[] } {
  const disk = diskDbOf(ctx.db);
  const priv = peekPrivateDb(disk);
  return { disk, dbs: priv ? [disk, priv] : [disk] };
}

function total(
  removed: Record<string, number>,
  ext: Record<string, ForgetCounts>,
): number {
  let n = 0;
  for (const v of Object.values(removed)) n += v;
  for (const counts of Object.values(ext))
    for (const v of Object.values(counts)) n += v;
  return n;
}

/** Remove queue jobs and recurring schedules for messages and rules being forgotten. */
async function dropJobs(
  queue: Queue | undefined,
  messageIds: string[],
  ruleIds: string[],
  logger?: Logger,
): Promise<{ removed: number; busy: number }> {
  let removed = 0;
  let busy = 0;
  if (!queue) return { removed, busy };
  for (const id of messageIds) {
    try {
      const job = await queue.getJob(`msg-${id}`);
      if (!job) continue;
      await job.remove();
      removed++;
    } catch {
      busy++; // being processed now: it is locked
    }
  }
  for (const id of ruleIds) {
    try {
      if (await queue.removeJobScheduler(`recurring-${id}`)) removed++;
    } catch (err) {
      logger?.warn(
        { err: (err as Error).name },
        'Forget: a recurring schedule could not be removed',
      );
      busy++;
    }
  }
  return { removed, busy };
}

async function runHooks(
  fctx: ForgetContext,
  run: (
    h: ReturnType<typeof forgetHooks>[number]['hook'],
  ) => ForgetCounts | Promise<ForgetCounts> | undefined,
): Promise<Record<string, ForgetCounts>> {
  const out: Record<string, ForgetCounts> = {};
  for (const { name, hook } of forgetHooks()) {
    const counts = await run(hook);
    if (counts) out[name] = counts;
  }
  return out;
}

/** The person's LIDs: from the WhatsApp login, its in-memory cache, and stored votes and answers. */
function lidsFor(ctx: AppContext, dbs: Database[], phone: string): string[] {
  const lids = new Set<string>(ctx.signalKeys?.lidsOf(phone) ?? []);
  const cached = (
    ctx.getSocket?.() as {
      signalRepository?: {
        lidMapping?: { mappingCache?: { get(k: string): unknown } };
      };
    } | null
  )?.signalRepository?.lidMapping?.mappingCache?.get(`pn:${phone}`);
  if (typeof cached === 'string' && /^\d+$/.test(cached)) lids.add(cached);
  for (const db of dbs) {
    for (const r of db
      .select({ jid: pollVotes.voterJid })
      .from(pollVotes)
      .where(
        and(eq(pollVotes.voterPhone, phone), like(pollVotes.voterJid, '%@lid')),
      )
      .all())
      lids.add(r.jid.split('@')[0].split(':')[0]);
    for (const r of db
      .select({ jid: eventResponses.responderJid })
      .from(eventResponses)
      .where(
        and(
          eq(eventResponses.responderPhone, phone),
          like(eventResponses.responderJid, '%@lid'),
        ),
      )
      .all())
      lids.add(r.jid.split('@')[0].split(':')[0]);
  }
  return [...lids].filter((l) => /^\d{5,20}$/.test(l));
}

/** Delete the rows of one chat (or several JIDs of one person) from the chat-keyed tables. */
function forgetChatRows(
  db: Database,
  jids: string[],
  removed: Record<string, number>,
): void {
  const add = (k: string, n: number) => {
    removed[k] = (removed[k] ?? 0) + n;
  };
  if (holdsOwnRows(db, 'chat_activity'))
    add(
      'chatActivity',
      db.delete(chatActivity).where(inArray(chatActivity.jid, jids)).run()
        .changes,
    );
  if (holdsOwnRows(db, 'chat_list_chats'))
    add(
      'chatLists',
      db.delete(chatListChats).where(inArray(chatListChats.chatJid, jids)).run()
        .changes,
    );
  // Polls and event cards this account sent into the chat, with every answer to them
  const pollIds = db
    .select({ id: polls.id })
    .from(polls)
    .where(inArray(polls.chatJid, jids))
    .all()
    .map((r) => r.id);
  if (pollIds.length) {
    add(
      'pollVotes',
      db.delete(pollVotes).where(inArray(pollVotes.pollId, pollIds)).run()
        .changes,
    );
    add(
      'polls',
      db.delete(polls).where(inArray(polls.id, pollIds)).run().changes,
    );
  }
  const eventIds = db
    .select({ id: events.id })
    .from(events)
    .where(inArray(events.chatJid, jids))
    .all()
    .map((r) => r.id);
  if (eventIds.length) {
    add(
      'eventResponses',
      db
        .delete(eventResponses)
        .where(inArray(eventResponses.eventId, eventIds))
        .run().changes,
    );
    add(
      'events',
      db.delete(events).where(inArray(events.id, eventIds)).run().changes,
    );
  }
}

export async function forgetPhone(
  ctx: AppContext,
  phone: string,
  queue?: Queue,
  logger?: Logger,
): Promise<ForgetResult> {
  const { disk, dbs } = dbsOf(ctx);
  const sock = ctx.getSocket?.() ?? null;
  const lids = lidsFor(ctx, dbs, phone);
  const jids = [`${phone}@s.whatsapp.net`, ...lids.map((l) => `${l}@lid`)];
  const contactPhones = [`+${phone}`, phone];
  const removed: Record<string, number> = {
    contacts: 0,
    contactLabels: 0,
    scheduledMessages: 0,
    recurringRules: 0,
    chatActivity: 0,
    chatLists: 0,
    polls: 0,
    pollVotes: 0,
    events: 0,
    eventResponses: 0,
    webhooks: 0,
    queueJobs: 0,
    recentMessages: 0,
    chatState: 0,
    heldVotes: 0,
    signalKeys: 0,
    archivedSignalKeys: 0,
    keyRecipients: 0,
  };
  const messageIds: string[] = [];
  const ruleIds: string[] = [];

  for (const db of dbs) {
    db.transaction(() => {
      // Contacts, and what was scheduled for them
      const contactIds = db
        .select({ id: contacts.id })
        .from(contacts)
        .where(inArray(contacts.phone, contactPhones))
        .all()
        .map((r) => r.id);
      if (contactIds.length) {
        const msgs = db
          .select({ id: scheduledMessages.id })
          .from(scheduledMessages)
          .where(inArray(scheduledMessages.contactId, contactIds))
          .all()
          .map((r) => r.id);
        messageIds.push(...msgs);
        if (msgs.length)
          removed.scheduledMessages += db
            .delete(scheduledMessages)
            .where(inArray(scheduledMessages.id, msgs))
            .run().changes;
        if (holdsOwnRows(db, 'recurring_rules')) {
          const rules = db
            .select({ id: recurringRules.id })
            .from(recurringRules)
            .where(inArray(recurringRules.contactId, contactIds))
            .all()
            .map((r) => r.id);
          ruleIds.push(...rules);
          if (rules.length)
            removed.recurringRules += db
              .delete(recurringRules)
              .where(inArray(recurringRules.id, rules))
              .run().changes;
        }
        if (holdsOwnRows(db, 'contact_labels'))
          removed.contactLabels += db
            .delete(contactLabels)
            .where(inArray(contactLabels.contactId, contactIds))
            .run().changes;
        removed.contacts += db
          .delete(contacts)
          .where(inArray(contacts.id, contactIds))
          .run().changes;
      }

      // Their 1:1 chat: last-wrote, chat lists, polls and events sent to them
      forgetChatRows(db, jids, removed);

      // Their votes and answers in any chat (groups)
      removed.pollVotes += db
        .delete(pollVotes)
        .where(
          or(
            inArray(pollVotes.voterJid, jids),
            eq(pollVotes.voterPhone, phone),
          ),
        )
        .run().changes;
      removed.eventResponses += db
        .delete(eventResponses)
        .where(
          or(
            inArray(eventResponses.responderJid, jids),
            eq(eventResponses.responderPhone, phone),
          ),
        )
        .run().changes;

      // Webhooks set up to watch only them
      if (holdsOwnRows(db, 'webhooks'))
        removed.webhooks += db
          .delete(webhooks)
          .where(inArray(webhooks.phone, contactPhones))
          .run().changes;
    });
  }

  markForgotten(messageIds);
  const jobs = await dropJobs(queue, messageIds, ruleIds, logger);
  removed.queueJobs = jobs.removed;

  // In memory
  if (sock) {
    removed.recentMessages = forgetRecentMessages(sock, jids);
    removed.chatState = forgetChatState(sock, jids);
  }
  const tokens = [phone, ...lids];
  // Who cast a held vote: its sender, and the chat for a vote in a 1:1 poll (a group's id
  // can hold its creator's number, so it is never read as a person)
  const userOf = (j: unknown) =>
    typeof j === 'string' ? j.split('@')[0].split(':')[0] : '';
  const mentions = (payload: Record<string | symbol, unknown>) => {
    const chat = typeof payload.chatId === 'string' ? payload.chatId : '';
    return [
      userOf(payload.from),
      userOf(payload.fromLid),
      chat.endsWith('@g.us') ? '' : userOf(chat),
    ].some((u) => u !== '' && tokens.includes(u));
  };
  for (const db of dbs) removed.heldVotes += forgetHeldVotes(db, mentions);

  // The WhatsApp login and its archived copies
  const keys = ctx.signalKeys?.forgetPerson(phone, lids);
  if (keys) {
    removed.signalKeys = keys.signalKeys;
    removed.archivedSignalKeys = keys.archivedSignalKeys;
    removed.keyRecipients = keys.keyRecipients;
  }

  const who: ForgetPerson = { phone, lids, jids };
  const fctx: ForgetContext = { db: disk, dbs, sock };
  const extensions = await runHooks(fctx, (h) => h.person?.(fctx, who));

  return {
    removed,
    extensions,
    total: total(removed, extensions),
    busyJobs: jobs.busy,
  };
}

export async function forgetGroup(
  ctx: AppContext,
  groupJid: string,
  queue?: Queue,
  logger?: Logger,
): Promise<ForgetResult> {
  const { disk, dbs } = dbsOf(ctx);
  const sock = ctx.getSocket?.() ?? null;
  const removed: Record<string, number> = {
    groups: 0,
    scheduledMessages: 0,
    chatActivity: 0,
    chatLists: 0,
    polls: 0,
    pollVotes: 0,
    events: 0,
    eventResponses: 0,
    queueJobs: 0,
    recentMessages: 0,
    chatState: 0,
    heldVotes: 0,
    signalKeys: 0,
    archivedSignalKeys: 0,
    keyRecipients: 0,
  };
  const messageIds: string[] = [];
  const pollIds: string[] = [];

  for (const db of dbs) {
    db.transaction(() => {
      const msgs = db
        .select({ id: scheduledMessages.id })
        .from(scheduledMessages)
        .where(eq(scheduledMessages.groupId, groupJid))
        .all()
        .map((r) => r.id);
      messageIds.push(...msgs);
      if (msgs.length)
        removed.scheduledMessages += db
          .delete(scheduledMessages)
          .where(inArray(scheduledMessages.id, msgs))
          .run().changes;
      pollIds.push(
        ...db
          .select({ id: polls.id })
          .from(polls)
          .where(eq(polls.chatJid, groupJid))
          .all()
          .map((r) => r.id),
      );
      forgetChatRows(db, [groupJid], removed);
      if (holdsOwnRows(db, 'groups'))
        removed.groups += db
          .delete(groups)
          .where(eq(groups.id, groupJid))
          .run().changes;
    });
  }

  markForgotten(messageIds);
  const jobs = await dropJobs(queue, messageIds, [], logger);
  removed.queueJobs = jobs.removed;

  if (sock) {
    removed.recentMessages = forgetRecentMessages(sock, [groupJid]);
    removed.chatState = forgetChatState(sock, [groupJid]);
  }
  for (const db of dbs)
    removed.heldVotes += forgetHeldVotes(
      db,
      (p) =>
        p.chatJid === groupJid ||
        (typeof p.pollId === 'string' && pollIds.includes(p.pollId)),
    );

  const keys = ctx.signalKeys?.forgetGroup(groupJid);
  if (keys) {
    removed.signalKeys = keys.signalKeys;
    removed.archivedSignalKeys = keys.archivedSignalKeys;
  }

  const fctx: ForgetContext = { db: disk, dbs, sock };
  const extensions = await runHooks(fctx, (h) => h.group?.(fctx, groupJid));

  return {
    removed,
    extensions,
    total: total(removed, extensions),
    busyJobs: jobs.busy,
  };
}
