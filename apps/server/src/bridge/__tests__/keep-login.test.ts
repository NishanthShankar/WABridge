import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';

/** A stand-in for the Baileys socket: records listeners, never touches the network. */
function fakeSocket(version: unknown) {
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  return {
    version,
    user: { id: '911234567890:1@s.whatsapp.net', name: 'Test' },
    ev: {
      on: (name: string, fn: (...a: unknown[]) => void) => {
        listeners.set(name, [...(listeners.get(name) ?? []), fn]);
      },
      removeAllListeners: (name: string) => listeners.delete(name),
    },
    end() {},
    // Like Baileys: asking for a code writes the phone into the saved login, linked or not
    requestPairingCode: async (phone: string) => {
      h.codeRequests.push(phone);
      if (h.codeFails) throw new Error('rate-overlimit');
      h.db().run(sql`INSERT INTO auth_state (key, value, updated_at) VALUES ('creds', ${'pending-' + phone}, 1)`);
      return 'ABCD1234';
    },
    emit: (name: string, ...args: unknown[]) => (listeners.get(name) ?? []).forEach((fn) => fn(...args)),
  };
}

const h = vi.hoisted(() => ({
  sockets: [] as ReturnType<typeof fakeSocket>[],
  browsers: [] as unknown[],
  codeRequests: [] as string[],
  codeFails: false,
  db: (() => null) as unknown as () => BetterSQLite3Database,
  waWeb: vi.fn(),
  repo: vi.fn(),
  down: vi.fn(),
  restored: vi.fn(),
}));

vi.mock('@whiskeysockets/baileys', () => ({
  default: (opts: { version: unknown; browser: unknown }) => {
    const s = fakeSocket(opts.version);
    h.browsers.push(opts.browser);
    h.sockets.push(s);
    return s;
  },
  Browsers: { macOS: (browser: string) => ['Mac OS', browser, '14.4.1'] },
  // A TypeScript enum: names to codes and codes back to names
  DisconnectReason: {
    loggedOut: 401, forbidden: 403, connectionReplaced: 440, restartRequired: 515, timedOut: 408,
    401: 'loggedOut', 403: 'forbidden', 440: 'connectionReplaced', 515: 'restartRequired', 408: 'timedOut',
  },
  fetchLatestWaWebVersion: h.waWeb,
  fetchLatestBaileysVersion: h.repo,
}));
// Linked exactly when a login is saved: the real adapter reads creds.me from that row
vi.mock('../auth-state.js', () => ({
  useSQLiteAuthState: async (db: BetterSQLite3Database) => {
    const row = db.get<{ value: string } | undefined>(sql`SELECT value FROM auth_state WHERE key = 'creds'`);
    const me = { id: '911234567890:1@s.whatsapp.net' };
    // A login WhatsApp has linked carries the account it signed; a requested code does not
    const creds = !row ? {} : row.value.startsWith('pending-') ? { me } : { me, account: {} };
    return { state: { creds }, saveCreds: async () => {} };
  },
}));
vi.mock('../../webhooks/connection-events.js', () => ({
  announceConnectionDown: (_db: unknown, _l: unknown, d: unknown) => h.down(d),
  announceConnectionRestored: (_db: unknown, _l: unknown, d: unknown) => h.restored(d),
}));

import { configSchema } from '../../config/schema.js';
import { ConnectionManager } from '../socket.js';
import { resetWaVersionState } from '../wa-version.js';

const MIN = 60_000;

function createTestDb(): BetterSQLite3Database {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE auth_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE session_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE auth_state_archive (
      id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, batch TEXT NOT NULL, reason TEXT NOT NULL,
      key TEXT NOT NULL, value TEXT NOT NULL, archived_at INTEGER NOT NULL);
  `);
  return drizzle(sqlite);
}

let db: BetterSQLite3Database;
const count = (table: string) => db.get<{ n: number }>(sql.raw(`SELECT COUNT(*) AS n FROM ${table}`)).n;
const saveLogin = (marker = 'login-1') => {
  db.run(sql`INSERT INTO auth_state (key, value, updated_at) VALUES ('creds', ${marker}, 1), ('session-a', ${marker}, 1)`);
};
const savedLogin = () =>
  db.get<{ value: string } | undefined>(sql`SELECT value FROM auth_state WHERE key = 'creds'`)?.value;

const manager = (broadcasts: object[] = []) =>
  new ConnectionManager(db, configSchema.parse({}), (m) => broadcasts.push(m), pino({ level: 'silent' }), 'k'.repeat(32));

const last = () => h.sockets[h.sockets.length - 1];
const close = (code: number) =>
  last().emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: code } } },
  });
const open = () => last().emit('connection.update', { connection: 'open' });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  resetWaVersionState();
  db = createTestDb();
  h.db = () => db;
  h.codeRequests.length = 0;
  h.codeFails = false;
  h.sockets.length = 0;
  h.browsers.length = 0;
  for (const fn of [h.waWeb, h.repo, h.down, h.restored]) fn.mockReset();
  h.waWeb.mockResolvedValue({ version: [2, 3000, 900], isLatest: true });
  h.repo.mockResolvedValue({ version: [2, 3000, 950], isLatest: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a linked number that cannot connect', () => {
  it('keeps its login and keeps retrying through a four hour outage', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    for (let i = 0; i < 40; i++) {
      close(408);
      await vi.advanceTimersByTimeAsync(6 * MIN);
    }
    expect(savedLogin()).toBe('login-1');
    expect(count('auth_state')).toBe(2);
    expect(count('auth_state_archive')).toBe(0);
    expect(h.sockets).toHaveLength(41);
    expect(cm.getHealth().linked).toBe(true);
    expect(cm.getHealth().downSince).not.toBeNull();

    // ...and comes straight back when WhatsApp lets it in
    open();
    expect(cm.getHealth().status).toBe('connected');
    expect(cm.getHealth().downSince).toBeNull();
    cm.destroy();
  });

  it('slows down after max_retry_minutes instead of giving up', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    for (let i = 0; i < 8; i++) {
      close(408);
      await vi.advanceTimersByTimeAsync(6 * MIN);
    }
    const before = h.sockets.length;
    close(408);
    // Slow retries are about 5 minutes apart: nothing after 3, a new attempt by 6.5
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(h.sockets).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(3.5 * MIN);
    expect(h.sockets).toHaveLength(before + 1);
    cm.destroy();
  });

  it('sends connection.down once per outage and connection.restored when it ends', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    close(408);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    close(408);
    expect(h.down).not.toHaveBeenCalled(); // under alert_after_minutes
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(6 * MIN);
      close(408);
    }
    expect(h.down).toHaveBeenCalledTimes(1);
    expect(h.down.mock.calls[0][0]).toMatchObject({ reason: 'timedOut', code: 408, needsPairing: false });
    await vi.advanceTimersByTimeAsync(6 * MIN);
    open();
    expect(h.restored).toHaveBeenCalledTimes(1);
    cm.destroy();
  });

  it('a short blip sends neither event', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    close(428);
    await vi.advanceTimersByTimeAsync(MIN);
    open();
    expect(h.down).not.toHaveBeenCalled();
    expect(h.restored).not.toHaveBeenCalled();
    cm.destroy();
  });
});

describe('WhatsApp refusing the client version (405)', () => {
  it('keeps the login, waits, and retries with a version from the next source', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    expect(last().version).toEqual([2, 3000, 900]);
    close(405);
    expect(cm.getHealth().lastDisconnect).toMatchObject({ code: 405, reason: 'clientOutdated' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.sockets).toHaveLength(1); // not hammering: at least a minute between tries
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(2);
    expect(last().version).toEqual([2, 3000, 950]);
    expect(savedLogin()).toBe('login-1');
    cm.destroy();
  });

  it('a day of refusals still does not cost the login', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    for (let i = 0; i < 24 * 6; i++) {
      close(405);
      await vi.advanceTimersByTimeAsync(10 * MIN);
    }
    expect(savedLogin()).toBe('login-1');
    expect(count('auth_state_archive')).toBe(0);
    cm.destroy();
  });

  it('remembers the version that connected, for the next start', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    const row = db.get<{ value: string }>(sql`SELECT value FROM session_meta WHERE key = 'wa_version_ok'`);
    expect(JSON.parse(row.value)).toEqual([2, 3000, 900]);
    cm.destroy();
  });
});

describe('dropping a login', () => {
  it('logged out (401): the login is archived, not destroyed, and connection.down says pair again', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    close(401);
    await settle();
    expect(count('auth_state')).toBe(0);
    expect(count('auth_state_archive')).toBe(2);
    expect(cm.getHealth().linked).toBe(false);
    expect(h.down.mock.calls[0][0]).toMatchObject({ code: 401, needsPairing: true });
    cm.destroy();
  });

  it('restoreArchivedLogin() puts the dropped login back and connects with it', async () => {
    saveLogin('login-1');
    const cm = manager();
    await cm.connect();
    open();
    close(401);
    await settle();
    expect(await cm.restoreArchivedLogin()).toBe(true);
    expect(savedLogin()).toBe('login-1');
    expect(count('auth_state')).toBe(2);
    expect(count('auth_state_archive')).toBe(0);
    expect(cm.getHealth().linked).toBe(true);
    expect(await cm.restoreArchivedLogin()).toBe(false); // nothing left to restore
    cm.destroy();
  });

  it('keeps only the newest three dropped logins', async () => {
    const cm = manager();
    for (let i = 1; i <= 5; i++) {
      saveLogin(`login-${i}`);
      await cm.connect();
      await vi.advanceTimersByTimeAsync(1000); // batches are named by time
      await cm.forceResetToPairing();
    }
    const kept = db.all<{ value: string }>(
      sql`SELECT DISTINCT value FROM auth_state_archive ORDER BY value`,
    );
    expect(kept.map((r) => r.value)).toEqual(['login-3', 'login-4', 'login-5']);
    cm.destroy();
  });

  it('resetting a number that was never linked archives nothing', async () => {
    const cm = manager();
    await cm.connect();
    db.run(sql`INSERT INTO auth_state_archive (batch, reason, key, value, archived_at) VALUES ('b', 'reset', 'creds', 'good', 1)`);
    await cm.forceResetToPairing();
    expect(count('auth_state_archive')).toBe(1);
    cm.destroy();
  });
});

describe('an unlinked number', () => {
  it('shows QR codes while the pairing window is open, then stops asking WhatsApp', async () => {
    const cm = manager();
    await cm.connect();
    expect(h.sockets).toHaveLength(1);
    // QR codes time out about every two and a half minutes
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(2.5 * MIN);
      close(408);
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(h.sockets).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(3 * MIN); // past the 10 minute window
    close(408);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(h.sockets).toHaveLength(4);
    expect(cm.getSocket()).toBeNull();
    expect(cm.getHealth()).toMatchObject({ status: 'pairing', linked: false });
    expect(h.down).not.toHaveBeenCalled();
    cm.destroy();
  });

  it('asking for the QR starts pairing again', async () => {
    const cm = manager();
    await cm.connect();
    await vi.advanceTimersByTimeAsync(11 * MIN);
    close(408);
    await settle();
    expect(cm.getSocket()).toBeNull();

    expect(cm.getLastQr()).toBeNull(); // none yet, but this wakes it
    cm.getLastQrRaw();
    await settle();
    expect(h.sockets).toHaveLength(2);
    expect(cm.getSocket()).toBe(last());
    cm.destroy();
  });

  it('pairs normally: scan, restart required, connected', async () => {
    const cm = manager();
    await cm.connect();
    last().emit('connection.update', { qr: 'QR-1' });
    await settle();
    saveLogin(); // the scan saved a login
    close(515);
    await settle();
    expect(h.sockets).toHaveLength(2);
    open();
    expect(cm.getHealth()).toMatchObject({ status: 'connected', linked: true });
    cm.destroy();
  });

  it('asking for the QR of a linked number does nothing', async () => {
    saveLogin();
    const cm = manager();
    await cm.connect();
    open();
    cm.getLastQr();
    cm.requestPairing();
    await settle();
    expect(h.sockets).toHaveLength(1);
    cm.destroy();
  });
});

describe('the browser a number is linked as', () => {
  it('is a standard one by default', async () => {
    const cm = manager();
    await cm.connect();
    expect(h.browsers[0]).toEqual(['Mac OS', 'Chrome', '14.4.1']);
    cm.destroy();
  });

  it('carries a configured name instead', async () => {
    const cm = new ConnectionManager(
      db,
      configSchema.parse({ whatsapp: { browser_name: 'MyBridge' } }),
      () => {},
      pino({ level: 'silent' }),
      'k'.repeat(32),
    );
    await cm.connect();
    expect(h.browsers[0]).toEqual(['MyBridge', 'Chrome', '22.0.0']);
    cm.destroy();
  });
});

describe('linking by pairing code', () => {
  const pendingFlag = () =>
    db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM session_meta WHERE key = 'pairing_code_pending'`).n;
  /** Ask for a code and let WhatsApp get ready (first QR) on the fresh connection. */
  const ask = async (cm: ConnectionManager, phone: string) => {
    const pending = cm.requestPairingCode(phone);
    pending.catch(() => {});
    await settle();
    last().emit('connection.update', { qr: 'QR' });
    await settle();
    return pending;
  };

  it('asks WhatsApp on a fresh connection and returns the code', async () => {
    const cm = manager();
    await cm.connect();
    const res = await ask(cm, '+91 98123-45678');
    expect(res).toEqual({ code: 'ABCD1234', phone: '919812345678', validForSeconds: 150 });
    expect(h.sockets).toHaveLength(2); // a new connection, so the code has its full lifetime
    expect(h.codeRequests).toEqual(['919812345678']);
    expect(pendingFlag()).toBe(1);
    cm.destroy();
  });

  it('wakes a number that had stopped asking for QR codes', async () => {
    const cm = manager();
    await cm.connect();
    await vi.advanceTimersByTimeAsync(11 * MIN);
    close(408);
    await settle();
    expect(cm.getSocket()).toBeNull();
    expect((await ask(cm, '919812345678')).code).toBe('ABCD1234');
    cm.destroy();
  });

  it('the code is entered: the number is linked and the login kept', async () => {
    const cm = manager();
    await cm.connect();
    await ask(cm, '919812345678');
    db.run(sql`DELETE FROM auth_state`);
    saveLogin('linked-by-code'); // WhatsApp linked it: the saved login now has the account
    close(515);
    await settle();
    open();
    expect(cm.getHealth()).toMatchObject({ status: 'connected', linked: true });
    expect(savedLogin()).toBe('linked-by-code');
    expect(pendingFlag()).toBe(0);
    cm.destroy();
  });

  it('the code is never entered: the half-made login is discarded and the QR comes back', async () => {
    const cm = manager();
    await cm.connect();
    await ask(cm, '919812345678');
    expect(savedLogin()).toBe('pending-919812345678');
    await vi.advanceTimersByTimeAsync(2.5 * MIN);
    close(408); // WhatsApp closes an unlinked connection
    await vi.advanceTimersByTimeAsync(5000);
    expect(count('auth_state')).toBe(0);
    expect(count('auth_state_archive')).toBe(0);
    expect(pendingFlag()).toBe(0);
    expect(cm.getHealth().linked).toBe(false);
    expect(cm.getSocket()).toBe(last());
    cm.destroy();
  });

  it('an unused code left over from before a restart is discarded on start', async () => {
    db.run(sql`INSERT INTO auth_state (key, value, updated_at) VALUES ('creds', 'pending-919812345678', 1)`);
    db.run(sql`INSERT INTO session_meta (key, value) VALUES ('pairing_code_pending', '1')`);
    const cm = manager();
    await cm.connect();
    expect(count('auth_state')).toBe(0);
    expect(cm.getHealth().linked).toBe(false);
    cm.destroy();
  });

  it('refuses a bad number, a linked number, and a second request straight after the first', async () => {
    const cm = manager();
    await cm.connect();
    for (const bad of ['', '12345', '09812345678', 'not a number', '9198123456789012345']) {
      await expect(cm.requestPairingCode(bad)).rejects.toMatchObject({ code: 'invalid_phone' });
    }
    await ask(cm, '919812345678');
    await expect(cm.requestPairingCode('919812345678')).rejects.toMatchObject({ code: 'too_soon' });
    await vi.advanceTimersByTimeAsync(21_000);
    expect((await ask(cm, '919812345678')).code).toBe('ABCD1234'); // the first, unused, is replaced
    cm.destroy();

    db.run(sql`DELETE FROM auth_state`);
    saveLogin();
    const linked = manager();
    await linked.connect();
    open();
    await expect(linked.requestPairingCode('919812345678')).rejects.toMatchObject({ code: 'already_linked' });
    expect(savedLogin()).toBe('login-1');
    linked.destroy();
  });

  it('says so when WhatsApp is not answering or refuses the request', async () => {
    const cm = manager();
    await cm.connect();
    const pending = cm.requestPairingCode('919812345678');
    pending.catch(() => {});
    await settle();
    close(405); // refused before any QR
    await expect(pending).rejects.toMatchObject({ code: 'not_ready' });

    h.codeFails = true;
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await expect(ask(cm, '919812345678')).rejects.toMatchObject({ code: 'failed' });
    cm.destroy();
  });
});
