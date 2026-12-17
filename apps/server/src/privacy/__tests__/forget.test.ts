import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createSignalKeyAccess } from '../../bridge/signal-keys.js';
import { type AppContext, setContext } from '../../context.js';
import { decrypt, encrypt, generateEncryptionKey } from '../../crypto/vault.js';
import { createDatabase } from '../../db/client.js';
import {
  events,
  authState,
  authStateArchive,
  chatActivity,
  chatListChats,
  contacts,
  eventResponses,
  groups,
  pollVotes,
  polls,
  recurringRules,
  scheduledMessages,
  webhooks,
} from '../../db/schema.js';
import {
  findMessage,
  rememberMessage,
} from '../../messages/recent-messages.js';
import { setPollSiblings } from '../../polls/poll-accounts.js';
import { holdVote, pendingVotes } from '../../polls/stealth-inbox.js';
import { deleteOldMessages } from '../../scheduling/history-cleanup.js';
import { clearForgetHooks, registerForgetHook } from '../forget-hooks.js';
import { createForgetRouter } from '../forget.router.js';

// Made-up numbers only
const OUR = '919800000000';
const PHONE = '919800000001';
const LID = '123450000000001';
const OTHER = '919800000009';
const OTHER_LID = '123450000000009';
const GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000002@g.us';
// An old-style group id carries its creator's phone number: here, the person's
const OLD_GROUP = `${PHONE}-1600000000@g.us`;

function setup() {
  const db = createDatabase(':memory:');
  migrate(db, { migrationsFolder: resolve(__dirname, '../../../drizzle') });
  const key = generateEncryptionKey();
  const now = new Date();
  const put = (k: string, v: unknown, table: 'live' | 'archive' = 'live') => {
    const value = encrypt(JSON.stringify(v), key);
    if (table === 'live')
      db.insert(authState).values({ key: k, value, updatedAt: now }).run();
    else
      db.insert(authStateArchive)
        .values({
          batch: 'b1',
          reason: 'reset',
          key: k,
          value,
          archivedAt: now,
        })
        .run();
  };

  // The person, by phone and LID, and someone else who must be left alone
  put(`lid-mapping-${PHONE}`, LID);
  put(`lid-mapping-${LID}_reverse`, PHONE);
  put(`device-list-${PHONE}`, ['0']);
  put(`session-${LID}_1.0`, { s: 1 });
  put(`session-${LID}_1.12`, { s: 1 });
  put(`tctoken-${LID}@lid`, { t: 1 });
  put(`sender-key-${GROUP}::${LID}_1::0`, { k: 1 });
  put(`sender-key-status@broadcast::${LID}_1::0`, { k: 1 });
  put(`sender-key-memory-${GROUP}`, {
    [`${LID}:0@lid`]: true,
    [`${OTHER_LID}:0@lid`]: true,
  });
  put(`session-${OTHER_LID}_1.0`, { s: 1 });
  put(`lid-mapping-${OTHER}`, OTHER_LID);
  put(`sender-key-${OLD_GROUP}::${OTHER_LID}_1::0`, { k: 1 });
  put(`sender-key-${OLD_GROUP}::555000000000000_1::3`, { k: 1 });
  put(`sender-key-${OLD_GROUP}::${LID}_1::0`, { k: 1 });
  put('pre-key-12', { p: 1 });
  put('creds', { me: OUR });
  put(`session-${LID}_1.0`, { s: 0 }, 'archive');
  put(`lid-mapping-${PHONE}`, LID, 'archive');
  put(`session-${OTHER_LID}_1.0`, { s: 0 }, 'archive');

  // Rows about them, and about others
  const contact = (id: string, phone: string) =>
    db
      .insert(contacts)
      .values({
        id,
        phone,
        createdAt: now,
        updatedAt: now,
        birthdayReminderEnabled: true,
      })
      .run();
  contact('c1', `+${PHONE}`);
  contact('c9', `+${OTHER}`);
  db.insert(groups)
    .values({ id: GROUP, name: 'g', createdAt: now, updatedAt: now })
    .run();
  db.insert(groups)
    .values({ id: OTHER_GROUP, name: 'g2', createdAt: now, updatedAt: now })
    .run();
  const msg = (id: string, c: { contactId?: string; groupId?: string }) =>
    db
      .insert(scheduledMessages)
      .values({
        id,
        ...c,
        content: 'hi',
        scheduledAt: now,
        status: 'sent',
        createdAt: now,
        updatedAt: now,
      })
      .run();
  msg('m1', { contactId: 'c1' });
  msg('m9', { contactId: 'c9' });
  msg('mg', { groupId: GROUP });
  db.insert(recurringRules)
    .values({
      id: 'r1',
      contactId: 'c1',
      type: 'daily',
      content: 'x',
      cronExpression: '0 0 9 * * *',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  for (const jid of [
    `${PHONE}@s.whatsapp.net`,
    `${LID}@lid`,
    `${OTHER}@s.whatsapp.net`,
    GROUP,
  ])
    db.insert(chatActivity).values({ jid, lastInboundAt: now }).run();
  db.insert(chatListChats)
    .values({ listId: 'l1', chatJid: `${PHONE}@s.whatsapp.net` })
    .run();
  db.insert(chatListChats)
    .values({ listId: 'l1', chatJid: `${OTHER}@s.whatsapp.net` })
    .run();
  const poll = (id: string, chatJid: string) =>
    db
      .insert(polls)
      .values({
        id,
        chatJid,
        name: 'p',
        options: '["a"]',
        selectableCount: 1,
        mode: 'updateEveryTime',
        secret: 's',
        createdAt: now,
      })
      .run();
  poll('p1', `${PHONE}@s.whatsapp.net`);
  poll('pg', GROUP);
  const vote = (pollId: string, voterJid: string, voterPhone: string | null) =>
    db
      .insert(pollVotes)
      .values({
        pollId,
        voterJid,
        voterPhone,
        selected: '["a"]',
        counted: true,
        at: now,
      })
      .run();
  vote('p1', `${PHONE}@s.whatsapp.net`, PHONE);
  vote('pg', `${LID}@lid`, PHONE);
  vote('pg', `${OTHER_LID}@lid`, OTHER);
  db.insert(events)
    .values({
      id: 'e1',
      chatJid: GROUP,
      name: 'e',
      startAt: now,
      secret: 's',
      createdAt: now,
    })
    .run();
  db.insert(eventResponses)
    .values({
      eventId: 'e1',
      responderJid: `${LID}@lid`,
      responderPhone: PHONE,
      response: 'going',
      at: now,
    })
    .run();
  db.insert(eventResponses)
    .values({
      eventId: 'e1',
      responderJid: `${OTHER_LID}@lid`,
      responderPhone: OTHER,
      response: 'going',
      at: now,
    })
    .run();
  db.insert(webhooks)
    .values({
      id: 'w1',
      phone: `+${PHONE}`,
      url: 'https://example.com/h',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(webhooks)
    .values({
      id: 'w0',
      phone: null,
      url: 'https://example.com/all',
      createdAt: now,
      updatedAt: now,
    })
    .run();

  // In memory
  const membership = { state: 'left' as 'left' | 'member' | 'unreachable' };
  const sock = {
    user: { id: `${OUR}:3@s.whatsapp.net`, lid: '555000000000000:3@lid' },
    async groupMetadata(_jid: string) {
      if (membership.state === 'left')
        // As Baileys throws it: WhatsApp's code in data, a generic 500 status
        throw Object.assign(new Error('x'), {
          data: 403,
          output: { statusCode: 500 },
        });
      if (membership.state === 'unreachable') throw new Error('Timed Out');
      return {
        participants: [
          { id: '555000000000000@lid' },
          { id: `${OTHER_LID}@lid` },
        ],
      };
    },
    signalRepository: {
      lidMapping: {
        mappingCache: new Map<string, string>([
          [`pn:${PHONE}`, LID],
          [`lid:${LID}`, PHONE],
        ]),
      },
    },
  };
  const at = Math.floor(Date.now() / 1000);
  rememberMessage(sock, {
    key: { remoteJid: `${PHONE}@s.whatsapp.net`, id: 'A', fromMe: false },
    message: { conversation: 'x' },
    messageTimestamp: at,
  });
  rememberMessage(sock, {
    key: {
      remoteJid: GROUP,
      participant: `${LID}@lid`,
      id: 'B',
      fromMe: false,
    },
    message: { conversation: 'x' },
    messageTimestamp: at,
  });
  rememberMessage(sock, {
    key: {
      remoteJid: GROUP,
      participant: `${OTHER_LID}@lid`,
      id: 'C',
      fromMe: false,
    },
    message: { conversation: 'x' },
    messageTimestamp: at,
  });
  // As the listener holds them: sender phone, sender LID, chat
  holdVote(db, {
    pollId: 'pg',
    from: PHONE,
    fromLid: `${LID}@lid`,
    chatId: OLD_GROUP,
  });
  holdVote(db, {
    pollId: 'pg',
    from: OTHER,
    fromLid: `${OTHER_LID}@lid`,
    chatId: OLD_GROUP,
  });

  // The queue: jobs by id, schedulers by key
  const jobs = new Set(['msg-m1', 'msg-m9', 'msg-mg']);
  const schedulers = new Set(['recurring-r1']);
  const queue = {
    async getJob(id: string) {
      return jobs.has(id)
        ? { remove: async () => void jobs.delete(id) }
        : undefined;
    },
    async removeJobScheduler(k: string) {
      return schedulers.delete(k);
    },
  };

  const health = { phoneNumber: OUR as string | null };
  const ctx = {
    db,
    tenantId: 't1',
    getSocket: () => sock,
    getHealth: () => ({ account: { phoneNumber: health.phoneNumber } }),
    signalKeys: createSignalKeyAccess(db, key, () => sock),
  } as unknown as AppContext;
  const app = new Hono();
  app.use('*', async (c, next) => {
    setContext(c, ctx);
    await next();
  });
  // biome-ignore lint/suspicious/noExplicitAny: test double for the BullMQ queue
  app.route('/api/forget', createForgetRouter(queue as any));
  const post = async (path: string, body: unknown) => {
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      // biome-ignore lint/suspicious/noExplicitAny: the answers are checked field by field
      body: (await res.json()) as Record<string, any>,
    };
  };
  const keyNames = (t: typeof authState | typeof authStateArchive) =>
    db
      .select({ key: t.key })
      .from(t as typeof authState)
      .all()
      .map((r) => r.key)
      .sort();
  const memory = () =>
    JSON.parse(
      decrypt(
        db
          .select()
          .from(authState)
          .all()
          .find((r) => r.key === `sender-key-memory-${GROUP}`)?.value ?? '',
        key,
      ),
    );
  const connected = { on: true };
  const realGetSocket = ctx.getSocket;
  (ctx as { getSocket: () => unknown }).getSocket = () =>
    connected.on ? realGetSocket() : null;
  return {
    db,
    sock,
    jobs,
    schedulers,
    post,
    keyNames,
    memory,
    membership,
    connected,
    health,
    putArchived: (k: string, v: unknown) => put(k, v, 'archive'),
  };
}

afterEach(() => {
  clearForgetHooks();
  setPollSiblings(null);
});

describe('POST /api/forget/phone', () => {
  it('removes everything about the person, by phone and LID, and nothing about anyone else', async () => {
    const t = setup();
    const seen: unknown[] = [];
    registerForgetHook('@test/ext', {
      person: (_ctx, who) => {
        seen.push(who);
        return { rows: 2 };
      },
    });

    const res = await t.post('/api/forget/phone', { phone: '+91 98000 00001' });
    expect(res.status).toBe(200);
    expect(res.body.phone).toBe(PHONE);
    expect(res.body.removed).toEqual({
      contacts: 1,
      contactLabels: 0,
      scheduledMessages: 1,
      recurringRules: 1,
      chatActivity: 2,
      chatLists: 1,
      polls: 1,
      pollVotes: 2,
      events: 0,
      eventResponses: 1,
      webhooks: 1,
      queueJobs: 2,
      recentMessages: 2,
      chatState: 0,
      heldVotes: 1,
      signalKeys: 9,
      archivedSignalKeys: 2,
      keyRecipients: 1,
    });
    expect(res.body.extensions).toEqual({ '@test/ext': { rows: 2 } });
    expect(res.body.busyJobs).toBe(0);
    expect(seen).toEqual([
      {
        phone: PHONE,
        lids: [LID],
        jids: [`${PHONE}@s.whatsapp.net`, `${LID}@lid`],
      },
    ]);

    // Others untouched
    expect(
      t.db
        .select()
        .from(contacts)
        .all()
        .map((r) => r.id),
    ).toEqual(['c9']);
    expect(
      t.db
        .select()
        .from(scheduledMessages)
        .all()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['m9', 'mg']);
    expect(
      t.db
        .select()
        .from(chatActivity)
        .all()
        .map((r) => r.jid)
        .sort(),
    ).toEqual([`${OTHER}@s.whatsapp.net`, GROUP].sort());
    expect(
      t.db
        .select()
        .from(pollVotes)
        .all()
        .map((r) => r.voterPhone),
    ).toEqual([OTHER]);
    expect(
      t.db
        .select()
        .from(eventResponses)
        .all()
        .map((r) => r.responderPhone),
    ).toEqual([OTHER]);
    expect(
      t.db
        .select()
        .from(webhooks)
        .all()
        .map((r) => r.id),
    ).toEqual(['w0']);
    expect([...t.jobs].sort()).toEqual(['msg-m9', 'msg-mg']);
    expect(t.schedulers.size).toBe(0);
    expect(t.keyNames(authState)).toEqual(
      [
        'creds',
        `lid-mapping-${OTHER}`,
        'pre-key-12',
        `sender-key-${OLD_GROUP}::${OTHER_LID}_1::0`,
        `sender-key-${OLD_GROUP}::555000000000000_1::3`,
        `sender-key-memory-${GROUP}`,
        `session-${OTHER_LID}_1.0`,
      ].sort(),
    );
    expect(t.keyNames(authStateArchive)).toEqual([`session-${OTHER_LID}_1.0`]);
    expect(t.memory()).toEqual({ [`${OTHER_LID}:0@lid`]: true });
    expect(t.sock.signalRepository.lidMapping.mappingCache.size).toBe(0);
    expect(findMessage(t.sock, [GROUP], 'C')).not.toBeNull();
    expect(findMessage(t.sock, [GROUP], 'B')).toBeNull();
    expect(pendingVotes(t.db).map((v) => v.from)).toEqual([OTHER]);

    // Asking again: nothing left
    const again = await t.post('/api/forget/phone', { phone: PHONE });
    expect(again.status).toBe(200);
    expect(Object.values(again.body.removed).every((n) => n === 0)).toBe(true);
    expect(again.body.extensions).toEqual({ '@test/ext': { rows: 2 } }); // the fake always says 2
  });

  it('answers zeros for a person never seen', async () => {
    const t = setup();
    const res = await t.post('/api/forget/phone', { phone: '919800000077' });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(0);
  });

  it('takes one phone number only: not a list, a pattern, a JID, or this account’s own', async () => {
    const t = setup();
    for (const body of [
      { phone: [PHONE] },
      { phone: '9198%' },
      { phone: `${PHONE}@s.whatsapp.net` },
      { phone: `${PHONE},${OTHER}` },
      { phone: PHONE, extra: 1 },
      {},
    ])
      expect((await t.post('/api/forget/phone', body)).status).toBe(400);
    const own = await t.post('/api/forget/phone', { phone: OUR });
    expect(own.status).toBe(400);
    expect(own.body.error).toBe('own_number');
    expect(t.keyNames(authState)).toContain('creds');
  });
});

describe('forgetting the creator of an old-style group', () => {
  it('takes only their own key for it, never the other members’ or ours', async () => {
    const t = setup();
    expect((await t.post('/api/forget/phone', { phone: PHONE })).status).toBe(
      200,
    );
    const keys = t.keyNames(authState);
    expect(keys).toContain(`sender-key-${OLD_GROUP}::${OTHER_LID}_1::0`);
    expect(keys).toContain(`sender-key-${OLD_GROUP}::555000000000000_1::3`);
    expect(keys).not.toContain(`sender-key-${OLD_GROUP}::${LID}_1::0`);
  });
});

describe('the account’s own number', () => {
  it('is refused while pairing, when only an archived login knows it', async () => {
    const t = setup();
    const ARCHIVED = '919800000055';
    t.putArchived('creds', {
      me: {
        id: `${ARCHIVED}:4@s.whatsapp.net`,
        lid: '777000000000000:4@lid',
      },
    });
    t.connected.on = false;
    t.health.phoneNumber = null;
    const res = await t.post('/api/forget/phone', { phone: ARCHIVED });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('own_number');
  });
});

describe('POST /api/forget/group', () => {
  it('drops the group chat and its keys, also after leaving it, and only once', async () => {
    const t = setup();
    registerForgetHook('@test/ext', { group: () => ({ seals: 1 }) });
    const res = await t.post('/api/forget/group', { groupId: GROUP });
    expect(res.status).toBe(200);
    expect(res.body.removed).toMatchObject({
      groups: 1,
      scheduledMessages: 1,
      chatActivity: 1,
      polls: 1,
      pollVotes: 2,
      events: 1,
      eventResponses: 2,
      queueJobs: 1,
      recentMessages: 2,
      heldVotes: 2,
      signalKeys: 2,
    });
    expect(res.body.extensions).toEqual({ '@test/ext': { seals: 1 } });
    expect(
      t.db
        .select()
        .from(groups)
        .all()
        .map((r) => r.id),
    ).toEqual([OTHER_GROUP]);
    expect(t.keyNames(authState).some((k) => k.includes(GROUP))).toBe(false);
    // The person's own Status key is not the group's
    expect(t.keyNames(authState)).toContain(
      `sender-key-status@broadcast::${LID}_1::0`,
    );

    const again = await t.post('/api/forget/group', { groupId: GROUP });
    expect(Object.values(again.body.removed).every((n) => n === 0)).toBe(true);
  });

  it('refuses while the account is still in the group, offline, or when it cannot tell', async () => {
    const t = setup();
    t.membership.state = 'member';
    const member = await t.post('/api/forget/group', { groupId: GROUP });
    expect(member.status).toBe(409);
    expect(member.body.error).toBe('still_member');
    t.membership.state = 'unreachable';
    expect((await t.post('/api/forget/group', { groupId: GROUP })).status).toBe(
      503,
    );
    t.membership.state = 'left';
    t.connected.on = false;
    expect(
      (await t.post('/api/forget/group', { groupId: GROUP })).body.error,
    ).toBe('not_connected');
    expect(t.db.select().from(groups).all()).toHaveLength(2);
  });

  it('refuses while another number of the tenant is still in the group', async () => {
    const t = setup();
    const sibling = { state: 'member' as 'member' | 'left' | 'offline' };
    setPollSiblings(() => [
      {
        db: createDatabase(':memory:'),
        getSocket: () =>
          sibling.state === 'offline'
            ? null
            : ({
                user: { id: '919800000066:2@s.whatsapp.net' },
                async groupMetadata() {
                  if (sibling.state === 'left')
                    throw Object.assign(new Error('x'), { data: 404 });
                  return {
                    participants: [{ id: '919800000066@s.whatsapp.net' }],
                  };
                },
              } as never),
      },
    ]);
    const member = await t.post('/api/forget/group', { groupId: GROUP });
    expect(member.status).toBe(409);
    expect(member.body.error).toBe('still_member');
    sibling.state = 'offline';
    expect(
      (await t.post('/api/forget/group', { groupId: GROUP })).body.error,
    ).toBe('check_failed');
    expect(t.db.select().from(groups).all()).toHaveLength(2);
    sibling.state = 'left';
    expect((await t.post('/api/forget/group', { groupId: GROUP })).status).toBe(
      200,
    );
  });

  it('takes a group id only', async () => {
    const t = setup();
    for (const groupId of [`${PHONE}@s.whatsapp.net`, '%@g.us', 'x'])
      expect((await t.post('/api/forget/group', { groupId })).status).toBe(400);
  });
});

describe('deleteOldMessages', () => {
  it('deletes finished messages past the retention, cancelled and never-sent ones too; keeps pending', () => {
    const db = createDatabase(':memory:');
    migrate(db, { migrationsFolder: resolve(__dirname, '../../../drizzle') });
    const DAY = 86_400_000;
    const now = Date.now();
    const old = new Date(now - 100 * DAY);
    const recent = new Date(now - 10 * DAY);
    const row = (
      id: string,
      status: string,
      f: { sentAt?: Date; failedAt?: Date; updatedAt: Date },
    ) =>
      db
        .insert(scheduledMessages)
        .values({
          id,
          content: 'x',
          scheduledAt: old,
          status,
          createdAt: old,
          ...f,
        })
        .run();
    row('sent-old', 'sent', { sentAt: old, updatedAt: recent });
    row('sent-new', 'sent', { sentAt: recent, updatedAt: recent });
    row('delivered-old', 'delivered', { sentAt: old, updatedAt: old });
    row('failed-never-sent', 'failed', { failedAt: old, updatedAt: old });
    row('failed-new', 'failed', { failedAt: recent, updatedAt: recent });
    row('cancelled-old', 'cancelled', { updatedAt: old });
    row('cancelled-new', 'cancelled', { updatedAt: recent });
    row('pending-old', 'pending', { updatedAt: old });
    expect(deleteOldMessages(db, 90, now)).toBe(4);
    expect(
      db
        .select()
        .from(scheduledMessages)
        .all()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['cancelled-new', 'failed-new', 'pending-old', 'sent-new']);
    expect(deleteOldMessages(db, 0, now)).toBe(0);
  });
});
