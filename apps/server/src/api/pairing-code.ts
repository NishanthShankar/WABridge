import { Hono } from 'hono';
import type { Context } from 'hono';
import { getContext } from '../context.js';
import { PairingCodeError, type PairingCode } from '../bridge/socket.js';

const STATUS: Record<PairingCodeError['code'], 400 | 409 | 429 | 502 | 503> = {
  invalid_phone: 400,
  already_linked: 409,
  too_soon: 429,
  not_ready: 503,
  failed: 502,
};

/**
 * Ask for a pairing code and answer the request with it. Shared by POST /api/pairing-code
 * and by plugins that expose pairing some other way (a pairing-token URL, say).
 */
export async function answerPairingCode(
  c: Context,
  request: (phone: string) => Promise<PairingCode>,
): Promise<Response> {
  let phone: unknown;
  try {
    phone = ((await c.req.json()) as { phone?: unknown })?.phone;
  } catch {
    phone = undefined;
  }
  if (typeof phone !== 'string' && typeof phone !== 'number') {
    return c.json({ error: 'invalid_phone', message: 'send { "phone": "<number with country code>" }' }, 400);
  }
  try {
    return c.json(await request(String(phone)));
  } catch (err) {
    if (err instanceof PairingCodeError) {
      return c.json({ error: err.code, message: err.message }, STATUS[err.code]);
    }
    throw err;
  }
}

/**
 * POST /api/pairing-code  { "phone": "919812345678" }
 *   -> { "code": "ABCD1234", "phone": "919812345678", "validForSeconds": 150 }
 *
 * Link a number without a camera: the owner types the code on the phone
 * (Linked devices > Link a device > Link with phone number instead).
 */
export function createPairingCodeRouter() {
  const router = new Hono();
  router.post('/', (c) => {
    const { requestPairingCode } = getContext(c);
    if (!requestPairingCode) {
      return c.json({ error: 'not_supported', message: 'pairing by code is not available here' }, 501);
    }
    return answerPairingCode(c, requestPairingCode);
  });
  return router;
}
