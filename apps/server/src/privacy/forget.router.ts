import { zValidator } from '@hono/zod-validator';
import type { Queue } from 'bullmq';
import { Hono } from 'hono';
import type { Logger } from 'pino';
import { z } from 'zod';
import { getContext } from '../context.js';
import { diskDbOf } from '../db/private.js';
import { siblingsOf } from '../polls/poll-accounts.js';
import { ownJids } from '../webhooks/jid.js';
import { forgetGroup, forgetPhone, phoneDigits } from './forget.js';

/** One phone number, as a string. Never a list, a pattern or a JID. */
const phoneSchema = z.object({ phone: z.string().min(6).max(24) }).strict();

/** One group, by its id. */
const groupSchema = z
  .object({ groupId: z.string().regex(/^[0-9-]{6,40}@g\.us$/) })
  .strict();

/**
 * Forget a person or a group chat on this account. See privacy/forget.ts and docs/API.md
 * ("Forgetting a person").
 *
 * - POST /api/forget/phone  { "phone": "919812345678" }
 * - POST /api/forget/group  { "groupId": "120363000000000000@g.us" }  (works after leaving)
 *
 * Neither ever logs who was forgotten.
 */
export function createForgetRouter(queue?: Queue, logger?: Logger) {
  const router = new Hono();

  router.post('/phone', zValidator('json', phoneSchema), async (c) => {
    const ctx = getContext(c);
    const phone = phoneDigits(c.req.valid('json').phone);
    if (!phone)
      return c.json(
        { error: 'invalid_phone', message: 'phone must be one phone number' },
        400,
      );
    // Forgetting this account's own number would drop its own login keys. Ask everything that
    // knows it: the socket, the last health report, and every login kept (live or archived),
    // since the socket knows nothing while pairing and an archived login can be put back
    const sock = ctx.getSocket?.();
    const own = new Set<string>([
      ...(sock ? [...ownJids(sock)].map((j) => j.split('@')[0]) : []),
      ...[ctx.getHealth?.().account?.phoneNumber ?? ''].filter(Boolean),
      ...(ctx.signalKeys?.ownIds() ?? []),
    ]);
    const lids = ctx.signalKeys?.lidsOf(phone) ?? [];
    if (own.has(phone) || lids.some((l) => own.has(l)))
      return c.json(
        { error: 'own_number', message: 'This is the account’s own number' },
        400,
      );
    const result = await forgetPhone(ctx, phone, queue, logger);
    logger?.info(
      { tenant: ctx.tenantId, kind: 'phone', total: result.total },
      'Forgot a person',
    );
    return c.json({ phone, ...result });
  });

  router.post('/group', zValidator('json', groupSchema), async (c) => {
    const ctx = getContext(c);
    const { groupId } = c.req.valid('json');
    // Only after leaving: a sealed group unsealed while we are still in it would have its
    // next messages delivered readable, and the rows would simply grow back
    const sock = ctx.getSocket?.();
    if (!sock)
      return c.json(
        {
          error: 'not_connected',
          message:
            'WhatsApp is not connected: cannot check that the group was left',
        },
        503,
      );
    const left = await hasLeft(sock, groupId);
    if (left === null)
      return c.json(
        {
          error: 'check_failed',
          message: 'Could not check that the group was left. Try again.',
        },
        503,
      );
    if (!left)
      return c.json(
        {
          error: 'still_member',
          message: 'Leave the group first: POST /api/groups/:id/leave',
        },
        409,
      );
    // A seal belongs to the whole tenant: the other numbers of a multiuser tenant must have
    // left too, or the group's next messages to them would arrive readable
    for (const sibling of siblingsOf(diskDbOf(ctx.db))) {
      const other = sibling.getSocket();
      const gone = other ? await hasLeft(other, groupId) : null;
      if (gone === null)
        return c.json(
          {
            error: 'check_failed',
            message:
              'Could not check that every number of this account left the group. Try again when they are all connected.',
          },
          503,
        );
      if (!gone)
        return c.json(
          {
            error: 'still_member',
            message:
              'Another number of this account is still in the group. Leave it there first.',
          },
          409,
        );
    }
    const result = await forgetGroup(ctx, groupId, queue, logger);
    logger?.info(
      { tenant: ctx.tenantId, kind: 'group', total: result.total },
      'Forgot a group chat',
    );
    return c.json({ groupId, ...result });
  });

  return router;
}

type Sock = NonNullable<ReturnType<ReturnType<typeof getContext>['getSocket']>>;

const bare = (jid: string | null | undefined) =>
  jid ? `${jid.split('@')[0].split(':')[0]}@${jid.split('@')[1]}` : '';

/**
 * true: this account is not in the group (WhatsApp refuses to describe it to us, or we are not
 * among its members). false: still in it. null: could not tell (network, timeout).
 */
export async function hasLeft(
  sock: Sock,
  groupJid: string,
): Promise<boolean | null> {
  const own = ownJids(sock);
  try {
    const meta = await sock.groupMetadata(groupJid);
    const members = meta.participants ?? [];
    return !members.some((p) => {
      const q = p as { id?: string; lid?: string; phoneNumber?: string };
      return [q.id, q.lid, q.phoneNumber].some((j) => !!j && own.has(bare(j)));
    });
  } catch (err) {
    const e = err as {
      output?: { statusCode?: number };
      data?: unknown;
      message?: string;
    };
    // Baileys puts WhatsApp's own code in data (its Boom status is a generic 500)
    const code = typeof e.data === 'number' ? e.data : e.output?.statusCode;
    if (code === 401 || code === 403 || code === 404) return true;
    if (/forbidden|not-authorized|item-not-found/i.test(e.message ?? ''))
      return true;
    return null;
  }
}
