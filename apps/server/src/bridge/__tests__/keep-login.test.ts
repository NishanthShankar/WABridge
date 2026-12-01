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
    emit: (name: string, ...args: unknown[]) => (listeners.get(name) ?? []).forEach((fn) => fn(...args)),
  };
}

const h = vi.hoisted(() => ({
  sockets: [] as ReturnType<typeof fakeSocket>[],
  browsers: [] as unknown[],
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
    const row = db.get<{ n: number }>(sql`SELECT COUNT(*) AS n FROM auth_state`);
    return {
      state: { creds: row.n > 0 ? { me: { id: '911234567890:1@s.whatsapp.net' } } : {} },
      saveCreds: async () => {},
    };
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
