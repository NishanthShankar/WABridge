import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { setContext, type AppContext } from '../../context.js';
import { PairingCodeError } from '../../bridge/socket.js';
import { createPairingCodeRouter } from '../pairing-code.js';

function app(requestPairingCode?: AppContext['requestPairingCode']) {
  const a = new Hono();
  a.use('*', async (c, next) => {
    setContext(c, { requestPairingCode } as AppContext);
    await next();
  });
  a.route('/api/pairing-code', createPairingCodeRouter());
  return (body?: unknown) =>
    a.request('/api/pairing-code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? 'not json' : JSON.stringify(body),
    });
}

describe('POST /api/pairing-code', () => {
  it('returns the code for the phone', async () => {
    const seen: string[] = [];
    const post = app(async (phone) => {
      seen.push(phone);
      return { code: 'ABCD1234', phone, validForSeconds: 150 };
    });
    const res = await post({ phone: '919812345678' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ code: 'ABCD1234', phone: '919812345678', validForSeconds: 150 });
    expect(seen).toEqual(['919812345678']);
  });

  it('maps each refusal to its own status', async () => {
    const cases = [
      ['invalid_phone', 400],
      ['already_linked', 409],
      ['too_soon', 429],
      ['failed', 502],
      ['not_ready', 503],
    ] as const;
    for (const [code, status] of cases) {
      const post = app(async () => {
        throw new PairingCodeError(code, 'why');
      });
      const res = await post({ phone: '919812345678' });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: code, message: 'why' });
    }
  });

  it('a missing phone or body is 400 without asking WhatsApp', async () => {
    let asked = 0;
    const post = app(async (phone) => {
      asked++;
      return { code: 'X', phone, validForSeconds: 150 };
    });
    expect((await post({})).status).toBe(400);
    expect((await post()).status).toBe(400);
    expect(asked).toBe(0);
  });

  it('is 501 where pairing by code is not offered', async () => {
    expect((await app()({ phone: '919812345678' })).status).toBe(501);
  });
});
