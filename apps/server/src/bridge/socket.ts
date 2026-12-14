import makeWASocket, {
  Browsers,
  DisconnectReason,
  type ConnectionState,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import type { Logger } from 'pino';
import { createScrubbedLogger } from '../logging/scrub.js';
import { eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';

import type { AppConfig } from '../config/schema.js';
import { useSQLiteAuthState } from './auth-state.js';
import { type SignalKeyAccess, createSignalKeyAccess } from './signal-keys.js';
import {
  authState as authStateTable,
  authStateArchive,
  sessionMeta,
} from '../db/schema.js';
import type { ConnectionHealth, ConnectionStatus } from './types.js';
import {
  calculateBackoff,
  isRetryWindowExhausted,
} from './reconnect.js';
import {
  reportVersionAccepted,
  reportVersionRejected,
  resolveWaVersion,
  seedLastGoodVersion,
  type WaVersion,
} from './wa-version.js';
import { safeDispatcher } from '../net/safe-fetch.js';
import {
  announceConnectionDown,
  announceConnectionRestored,
} from '../webhooks/connection-events.js';
import type { createDatabase } from '../db/client.js';

/** WhatsApp refuses the client version we presented. Not in Baileys' DisconnectReason. */
const CLIENT_OUTDATED = 405;
/** While WhatsApp refuses our version, do not ask more often than this. */
const OUTDATED_MIN_DELAY_MS = 60_000;
/** How many dropped logins to keep for undoing a drop. */
const ARCHIVE_BATCHES_KEPT = 3;
/** session_meta key: the WhatsApp Web version this account last connected with. */
const VERSION_META_KEY = 'wa_version_ok';
/**
 * session_meta key: a pairing code was requested and the number is not linked yet. Asking for
 * a code writes the phone number into the saved login before anything is linked; if the code
 * is never used, that half-made login has to be thrown away before the next attempt.
 */
const PAIRING_PENDING_META_KEY = 'pairing_code_pending';
/** How long to wait for WhatsApp to be ready for a pairing code request. */
const PAIRING_READY_TIMEOUT_MS = 20_000;
/** Each request restarts the connection and voids the previous code: not more often than this. */
const PAIRING_CODE_COOLDOWN_MS = 20_000;
/**
 * A code works until the connection it was requested on closes, and WhatsApp closes an
 * unlinked connection after about 160 seconds. Told to the caller as a round figure.
 */
const PAIRING_CODE_VALID_SECONDS = 150;

export type PairingCodeErrorCode =
  | 'invalid_phone'
  | 'already_linked'
  | 'too_soon'
  | 'not_ready'
  | 'failed';

export class PairingCodeError extends Error {
  constructor(
    public readonly code: PairingCodeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PairingCodeError';
  }
}

export interface PairingCode {
  /** Eight characters. WhatsApp shows them as XXXX-XXXX. */
  code: string;
  /** The number the code is for, digits only with country code. */
  phone: string;
  /** About how long the code can be entered on the phone. */
  validForSeconds: number;
}

export type ArchiveReason = 'logged_out' | 'forbidden' | 'reset';

/** Function signature for broadcasting messages to WebSocket clients */
export type BroadcastFn = (message: object) => void;

/**
 * Manages the full WhatsApp connection lifecycle:
 * - Creates Baileys socket with encrypted auth state
 * - Broadcasts QR codes to WebSocket clients
 * - Handles all disconnect reasons per Baileys v7 spec
 * - Reconnects with exponential backoff, then slowly, for as long as it takes
 * - Drops the saved login only when WhatsApp says it is dead (logged out, forbidden) or an
 *   admin resets it, and archives it first. Being offline, for however long, never drops it.
 * - An unlinked number asks WhatsApp for QR codes only while somebody is pairing it
 *
 * PITFALL AVOIDANCE:
 * - Does NOT send ACKs (Baileys v7 removed them -- WhatsApp bans for ACK sending)
 * - Handles ALL DisconnectReason codes with explicit cases + default fallback
 * - Treats 428 (connectionClosed) as transient for backoff
 */
export class ConnectionManager {
  private sock: ReturnType<typeof makeWASocket> | null = null;
  private reconnectAttempt = 0;
  /** Set by destroy(). A destroyed manager never opens a socket again. */
  private destroyed = false;
  /** Bumped by every connect(); an older connect() that is still awaiting gives up. */
  private connectGeneration = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectedAt: Date | null = null;
  private lastDisconnect: {
    reason: string;
    code: number;
    at: Date;
  } | null = null;
  private status: ConnectionStatus = 'pairing';
  private retryStartedAt: Date | null = null;
  private account: { phoneNumber: string; name: string } | null = null;
  private lastQrDataUrl: string | null = null;
  private lastQrRaw: string | null = null;
  /** A WhatsApp number is linked (the saved login names an account). Set on every connect. */
  private linked = false;
  /** An unlinked number keeps a socket open for QR codes until this time (ms). */
  private pairingUntil = 0;
  /** Unlinked and nobody is pairing: no socket, no retries, until pairing is requested. */
  private pairingIdle = false;
  /** The WhatsApp Web version the current socket presented. */
  private currentVersion: WaVersion | null = null;
  /** Since when a linked number has been without a connection. */
  private downSince: Date | null = null;
  /** connection.down has been sent for the current outage. */
  private downAnnounced = false;
  /** Called at the next QR (the socket is then ready for a pairing code) or the next close. */
  private pairingReadyWaiters: Array<(ready: boolean) => void> = [];
  private pairingCodeBusy = false;
  private pairingCodeAt = 0;

  /** Callbacks invoked every time the connection opens (including reconnections) */
  private connectedCallbacks: Array<(sock: ReturnType<typeof makeWASocket>) => void> = [];

  private readonly maxRetryMs: number;
  private readonly slowDelayMs: number;
  private readonly alertAfterMs: number;
  private readonly pairingWindowMs: number;
  private readonly backoffConfig: {
    baseDelayMs: number;
    maxDelayMs: number;
  };

  constructor(
    private readonly db: BetterSQLite3Database,
    private readonly config: AppConfig,
    private readonly broadcast: BroadcastFn,
    private readonly logger: Logger,
    private readonly masterKey: string,
  ) {
    this.maxRetryMs = config.reconnect.max_retry_minutes * 60 * 1000;
    this.slowDelayMs = config.reconnect.slow_delay_ms;
    this.alertAfterMs = config.reconnect.alert_after_minutes * 60 * 1000;
    this.pairingWindowMs = config.whatsapp.pairing_window_minutes * 60 * 1000;
    this.backoffConfig = {
      baseDelayMs: config.reconnect.base_delay_ms,
      maxDelayMs: config.reconnect.max_delay_ms,
    };
  }

  /**
   * Returns current health state for the /api/health endpoint and WebSocket status.
   */
  getHealth(): ConnectionHealth {
    const now = Date.now();
    const uptime = this.connectedAt
      ? Math.floor((now - this.connectedAt.getTime()) / 1000)
      : 0;

    return {
      status: this.status,
      uptime,
      connectedAt: this.connectedAt?.toISOString() ?? null,
      lastDisconnect: this.lastDisconnect
        ? {
            reason: this.lastDisconnect.reason,
            code: this.lastDisconnect.code,
            at: this.lastDisconnect.at.toISOString(),
          }
        : null,
      reconnectAttempts: this.reconnectAttempt,
      downSince: this.downSince?.toISOString() ?? null,
      linked: this.linked,
      account: this.account,
    };
  }

  /**
   * Returns the last QR data URL (for sending to newly connected WS clients).
   * Asking for the QR counts as a pairing request: see requestPairing().
   */
  getLastQr(): string | null {
    this.requestPairing();
    return this.lastQrDataUrl;
  }

  /**
   * Returns the raw WhatsApp QR string (for callers that want to render their own image).
   * Asking for the QR counts as a pairing request: see requestPairing().
   */
  getLastQrRaw(): string | null {
    this.requestPairing();
    return this.lastQrRaw;
  }

  /**
   * Somebody wants to link a number. An unlinked account only talks to WhatsApp for
   * pairing_window_minutes after the last such request; without this it would ask for QR
   * codes around the clock, which nobody scans and WhatsApp can see.
   * The first QR arrives a moment later (WebSocket `qr` event, or ask again).
   * Does nothing when a number is linked.
   */
  requestPairing(): void {
    if (this.destroyed || this.linked) return;
    this.pairingUntil = Date.now() + this.pairingWindowMs;
    if (!this.pairingIdle) return;
    this.pairingIdle = false;
    this.logger.info('Pairing requested -- asking WhatsApp for a QR code');
    this.openSocket().catch((err) => {
      this.logger.error({ err }, 'Failed to start pairing');
    });
  }

  /**
   * Link by code instead of QR: ask WhatsApp for an eight-character code for this phone
   * number. The owner of the number enters it on the phone under Linked devices > Link a
   * device > Link with phone number instead. WhatsApp also sends that phone a notification.
   *
   * Opens a fresh connection for the request, so the code has its full lifetime. The QR stays
   * usable alongside. Only for a number that is not linked: reset it first to link another.
   */
  async requestPairingCode(phone: string): Promise<PairingCode> {
    const digits = String(phone ?? '').replace(/[\s()+.-]/g, '');
    if (!/^[1-9]\d{6,14}$/.test(digits)) {
      throw new PairingCodeError(
        'invalid_phone',
        'phone must be the full number with country code, digits only (e.g. 919812345678)',
      );
    }
    if (this.destroyed) throw new PairingCodeError('not_ready', 'this account is shut down');
    if (this.linked || this.status === 'connected') {
      throw new PairingCodeError('already_linked', 'a number is already linked; reset it first');
    }
    if (this.pairingCodeBusy) {
      throw new PairingCodeError('too_soon', 'a pairing code request is already in progress');
    }
    const wait = this.pairingCodeAt + PAIRING_CODE_COOLDOWN_MS - Date.now();
    if (wait > 0) {
      throw new PairingCodeError(
        'too_soon',
        `wait ${Math.ceil(wait / 1000)} s before asking for another code`,
      );
    }

    this.pairingCodeBusy = true;
    try {
      this.pairingUntil = Date.now() + this.pairingWindowMs;
      this.pairingIdle = false;
      const ready = this.waitUntilPairingReady();
      await this.openSocket();
      if (!(await ready) || !this.sock) {
        throw new PairingCodeError('not_ready', 'WhatsApp is not answering; try again in a minute');
      }
      // From here the saved login names this phone, linked or not: see PAIRING_PENDING_META_KEY
      this.setMeta(PAIRING_PENDING_META_KEY, '1');
      let code: string;
      try {
        code = await this.sock.requestPairingCode(digits);
      } catch (err) {
        this.logger.warn({ err: (err as Error).message }, 'Pairing code request failed');
        throw new PairingCodeError('failed', 'WhatsApp did not accept the pairing code request');
      }
      this.pairingCodeAt = Date.now();
      // The code itself is never logged: whoever has it can link a device to that number
      this.logger.info('Pairing code issued -- waiting for it to be entered on the phone');
      return { code, phone: digits, validForSeconds: PAIRING_CODE_VALID_SECONDS };
    } finally {
      this.pairingCodeBusy = false;
    }
  }

  /** Resolves true at the next QR, false at the next close or after a timeout. */
  private waitUntilPairingReady(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const done = (ready: boolean) => {
        clearTimeout(timer);
        this.pairingReadyWaiters = this.pairingReadyWaiters.filter((w) => w !== done);
        resolve(ready);
      };
      const timer = setTimeout(() => done(false), PAIRING_READY_TIMEOUT_MS);
      this.pairingReadyWaiters.push(done);
    });
  }

  private settlePairingReady(ready: boolean): void {
    for (const waiter of [...this.pairingReadyWaiters]) waiter(ready);
  }

  /**
   * Initialize Baileys socket and start WhatsApp connection.
   * On first run (no stored creds), displays QR code for pairing.
   * On subsequent runs, restores session from encrypted SQLite.
   */
  async connect(): Promise<void> {
    if (this.destroyed) return;
    // Starting (or restarting) an account opens the pairing window once, so a fresh install
    // shows its QR without anyone asking.
    this.pairingUntil = Date.now() + this.pairingWindowMs;
    this.pairingIdle = false;
    await this.openSocket();
  }

  /** Open a socket with the saved login. Reconnects come here, not through connect(). */
  private async openSocket(): Promise<void> {
    if (this.destroyed) return;
    const generation = ++this.connectGeneration;
    // destroy() or a newer connect() may run while this one awaits below. Without this
    // check the socket would be created anyway, on a manager nobody tracks any more.
    const superseded = () => this.destroyed || generation !== this.connectGeneration;

    // Clean up any existing socket before creating a new one
    this.cleanupSocket();

    const { state, saveCreds } = await useSQLiteAuthState(
      this.db,
      this.masterKey,
    );
    if (superseded()) return;

    if (this.getMeta(PAIRING_PENDING_META_KEY)) {
      if (state.creds?.me?.id && !state.creds?.account) {
        // A pairing code was requested and never used. The saved login names the phone but
        // WhatsApp never linked it; connecting with it would be refused. Start clean.
        this.db.delete(authStateTable).run();
        this.clearMeta(PAIRING_PENDING_META_KEY);
        this.logger.info('Unused pairing code discarded');
        return this.openSocket();
      }
      // Either the code was used (the login now carries the account WhatsApp signed) or
      // nothing was written: nothing to discard
      this.clearMeta(PAIRING_PENDING_META_KEY);
    }

    this.linked = Boolean(state.creds?.me?.id);
    if (!this.linked && Date.now() > this.pairingUntil) {
      this.idleUntilPairing();
      return;
    }

    // WhatsApp refuses versions below a moving minimum (405): look the current one up
    this.seedVersionFromDb();
    const { version, source } = await resolveWaVersion(this.logger);
    if (superseded()) return;
    this.currentVersion = version;
    this.logger.info({ version, source }, 'Using WA Web version');

    const sock = makeWASocket({
      auth: state,
      // The WhatsApp library's own log. Fixed at info, whatever log_level says: at debug and
      // trace it prints decrypted message content, which must never reach a log.
      logger: createScrubbedLogger({
        level: 'info',
        timestamp: () => `,"time":"${new Date().toJSON()}"`,
      }).child({ class: 'baileys' }),
      version,
      // NOTE: printQRInTerminal is deprecated in Baileys v7 -- we handle QR display ourselves
      // What the phone lists under Linked devices. Standard unless a name is configured.
      browser: this.config.whatsapp.browser_name
        ? [this.config.whatsapp.browser_name, 'Chrome', '22.0.0']
        : Browsers.macOS('Chrome'),
      markOnlineOnConnect: this.config.whatsapp.mark_online,
      // Media sent from a client's URL (mediaUrl, stickers, Status) is downloaded through a
      // connection that refuses private addresses (see net/safe-fetch.ts).
      options: { dispatcher: safeDispatcher } as RequestInit,
    });
    this.sock = sock;

    // A failed save must not become an unhandled rejection, which would end the process.
    sock.ev.on('creds.update', (...args: Parameters<typeof saveCreds>) => {
      Promise.resolve(saveCreds(...args)).catch((err) => {
        this.logger.error({ err }, 'Failed to save credentials');
      });
    });

    sock.ev.on(
      'connection.update',
      (update: Partial<ConnectionState>) => {
        // Ignore events from a socket this manager has already replaced or dropped.
        if (this.destroyed || this.sock !== sock) return;
        this.handleConnectionUpdate(update);
      },
    );
  }

  /**
   * Handle connection.update events from Baileys.
   */
  private async handleConnectionUpdate(
    update: Partial<ConnectionState>,
  ): Promise<void> {
    const { connection, lastDisconnect, qr } = update;

    // QR code received -- pairing mode
    if (qr) {
      this.status = 'pairing';
      this.reconnectAttempt = 0;
      this.lastQrRaw = qr;
      this.settlePairingReady(true);

      try {
        // Generate QR for web page (data URL) and broadcast to WebSocket clients
        const qrDataUrl = await QRCode.toDataURL(qr);
        if (this.destroyed) return;
        this.lastQrDataUrl = qrDataUrl;
        this.broadcast({ type: 'qr', data: qrDataUrl });

        // Terminal QR is opt-in (PRINT_QR=1). Under launchd stdout is a log file, and
        // every unpaired tenant reprinting its QR on each refresh bloats it.
        if (process.env.PRINT_QR === '1') {
          const qrTerminal = await QRCode.toString(qr, {
            type: 'terminal',
            small: true,
          });
          console.log('\n' + qrTerminal);
        }
      } catch (err) {
        this.logger.error({ err }, 'Failed to generate QR code');
      }

      this.logger.info('QR code generated -- scan with WhatsApp to pair');
    }

    // Connection opened
    if (connection === 'open') {
      this.status = 'connected';
      this.lastQrDataUrl = null;
      this.lastQrRaw = null;
      this.connectedAt = new Date();
      this.reconnectAttempt = 0;
      this.retryStartedAt = null;
      this.linked = true;
      this.pairingIdle = false;
      if (this.currentVersion) {
        reportVersionAccepted(this.currentVersion);
        this.rememberVersion(this.currentVersion);
      }
      if (this.downSince && this.downAnnounced) {
        announceConnectionRestored(this.database, this.logger, this.downSince);
      }
      this.downSince = null;
      this.downAnnounced = false;

      // Extract account info from socket user
      if (this.sock?.user) {
        const user = this.sock.user;
        this.account = {
          phoneNumber: user.id.split(':')[0] ?? user.id,
          name: user.name ?? '',
        };
      }

      this.broadcast({ type: 'status', data: this.getHealth() });
      this.logger.info(
        { account: this.account },
        'WhatsApp connected',
      );

      // Invoke onConnected callbacks (e.g., delivery status listener)
      if (this.sock) {
        for (const cb of this.connectedCallbacks) {
          try {
            cb(this.sock);
          } catch (err) {
            this.logger.error({ err }, 'onConnected callback error');
          }
        }
      }
    }

    // Connection closed
    if (connection === 'close') {
      const error = lastDisconnect?.error as Boom | undefined;
      const statusCode =
        error?.output?.statusCode ??
        DisconnectReason.connectionClosed;

      // Look up the reason name from DisconnectReason enum
      const reasonName =
        statusCode === CLIENT_OUTDATED
          ? 'clientOutdated'
          : ((DisconnectReason as Record<number, string>)[statusCode] ?? 'unknown');
      if (this.linked && this.downSince === null) this.downSince = new Date();
      this.settlePairingReady(false);

      this.lastDisconnect = {
        reason: reasonName,
        code: statusCode,
        at: new Date(),
      };

      this.logger.warn(
        { reason: reasonName, code: statusCode },
        'WhatsApp disconnected',
      );

      this.broadcast({ type: 'status', data: this.getHealth() });

      this.handleDisconnect(statusCode);
    }
  }

  /**
   * Handle disconnect based on Baileys status code.
   * Each DisconnectReason gets explicit handling with a default fallback.
   */
  private handleDisconnect(statusCode: number): void {
    if (this.destroyed) return;
    switch (statusCode) {
      // Permanent: user unlinked device from phone
      case DisconnectReason.loggedOut: // 401
        this.logger.info(
          'Logged out -- archiving credentials and resetting to pairing mode',
        );
        this.announceDown(true);
        this.dropLogin('logged_out');
        this.resetToPairing();
        break;

      // Permanent: another instance took over
      case DisconnectReason.connectionReplaced: // 440
        this.logger.warn(
          'Connection replaced by another client -- stopping',
        );
        this.status = 'disconnected';
        this.broadcast({ type: 'status', data: this.getHealth() });
        break;

      // Expected after auth -- immediate reconnect
      case DisconnectReason.restartRequired: // 515
        this.logger.info(
          'Restart required -- reconnecting immediately',
        );
        this.scheduleReconnect(0);
        break;

      // Forbidden: possible ban or policy violation
      case DisconnectReason.forbidden: // 403
        this.logger.error(
          'Connection forbidden (possible ban) -- archiving credentials and resetting to pairing mode',
        );
        this.announceDown(true);
        this.dropLogin('forbidden');
        this.resetToPairing();
        break;

      // WhatsApp refuses our client version. The login is fine; a newer version is needed.
      case CLIENT_OUTDATED: // 405
        if (this.currentVersion) reportVersionRejected(this.currentVersion);
        this.logger.error(
          { version: this.currentVersion },
          'WhatsApp refused this client version (405) -- keeping the login, retrying with a fresh version',
        );
        this.reconnectWithBackoff(OUTDATED_MIN_DELAY_MS);
        break;

      // Transient: all other codes (408, 411, 428, 500, 503, etc.)
      default:
        this.logger.info(
          { code: statusCode },
          'Transient disconnect -- reconnecting with backoff',
        );
        this.reconnectWithBackoff();
        break;
    }
  }

  /**
   * Reconnect with exponential backoff, for as long as it takes.
   *
   * A linked number is never given up on: after max_retry_minutes the retries slow down to
   * slow_delay_ms, and the saved login stays where it is. Only WhatsApp saying the login is
   * dead (401, 403) drops it. An outage on WhatsApp's side, however long, must not cost a
   * re-pairing.
   *
   * An unlinked number has nothing to reconnect to: it retries only while somebody is
   * pairing, then waits for the next pairing request.
   */
  private reconnectWithBackoff(minDelayMs = 0): void {
    if (this.destroyed) return;

    if (!this.linked && Date.now() > this.pairingUntil) {
      this.idleUntilPairing();
      return;
    }

    if (this.retryStartedAt === null) {
      this.retryStartedAt = new Date();
    }

    if (this.linked && this.downSince && Date.now() - this.downSince.getTime() >= this.alertAfterMs) {
      this.announceDown(false);
    }

    const slow =
      this.linked && isRetryWindowExhausted(this.retryStartedAt, this.maxRetryMs);
    const delay = Math.max(
      minDelayMs,
      slow
        ? calculateBackoff(0, { baseDelayMs: this.slowDelayMs, maxDelayMs: this.slowDelayMs })
        : calculateBackoff(this.reconnectAttempt, this.backoffConfig),
    );
    this.reconnectAttempt++;

    this.status = 'connecting';
    this.broadcast({ type: 'status', data: this.getHealth() });

    this.logger.info(
      {
        attempt: this.reconnectAttempt,
        delayMs: Math.round(delay),
        slow,
      },
      'Scheduling reconnect',
    );

    this.scheduleReconnect(delay);
  }

  /** connection.down, once per outage. */
  private announceDown(needsPairing: boolean): void {
    if (this.downAnnounced || !this.linked) return;
    this.downAnnounced = true;
    const down = {
      reason: this.lastDisconnect?.reason ?? 'unknown',
      code: this.lastDisconnect?.code ?? 0,
      since: this.downSince ?? new Date(),
      needsPairing,
    };
    this.logger.error(
      { ...down, since: down.since.toISOString() },
      needsPairing
        ? 'WhatsApp number unlinked -- it has to be paired again'
        : 'WhatsApp still not connected -- login kept, retrying',
    );
    announceConnectionDown(this.database, this.logger, down);
  }

  /**
   * Unlinked and nobody is pairing: close the socket and wait. requestPairing() (or asking
   * for the QR) starts it again.
   */
  private idleUntilPairing(): void {
    this.cleanupSocket();
    this.pairingIdle = true;
    this.reconnectAttempt = 0;
    this.retryStartedAt = null;
    this.status = 'pairing';
    this.lastQrDataUrl = null;
    this.lastQrRaw = null;
    this.broadcast({ type: 'status', data: this.getHealth() });
    this.logger.info('Not linked and nobody is pairing -- waiting for a pairing request');
  }

  /**
   * Schedule a reconnect after a delay.
   */
  private scheduleReconnect(delayMs: number): void {
    if (this.destroyed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket().catch((err) => {
        this.logger.error({ err }, 'Reconnect failed');
        this.reconnectWithBackoff();
      });
    }, delayMs);
  }

  /**
   * Reset to pairing mode for a fresh QR code.
   */
  private resetToPairing(): void {
    if (this.destroyed) return;
    this.reconnectAttempt = 0;
    this.retryStartedAt = null;
    this.status = 'pairing';
    this.account = null;
    this.connectedAt = null;
    this.downSince = null;
    this.downAnnounced = false;

    this.connect().catch((err) => {
      this.logger.error({ err }, 'Failed to reset to pairing mode');
    });
  }

  /** The database with its full type (the constructor takes the bare drizzle one). */
  private get database(): ReturnType<typeof createDatabase> {
    return this.db as unknown as ReturnType<typeof createDatabase>;
  }

  /**
   * Drop the saved login, keeping a copy in auth_state_archive.
   * Only for a login that is dead (logged out, forbidden) or reset by an admin. Never call
   * this for being offline: see reconnectWithBackoff().
   */
  private dropLogin(reason: ArchiveReason): void {
    try {
      this.db.transaction((tx) => {
        if (this.linked) {
          const batch = `${new Date().toISOString()}-${reason}`;
          const now = Math.floor(Date.now() / 1000);
          tx.run(sql`INSERT INTO auth_state_archive (batch, reason, key, value, archived_at)
                     SELECT ${batch}, ${reason}, key, value, ${now} FROM auth_state`);
          tx.run(sql`DELETE FROM auth_state_archive WHERE batch NOT IN (
                       SELECT batch FROM auth_state_archive
                       GROUP BY batch ORDER BY MAX(id) DESC LIMIT ${ARCHIVE_BATCHES_KEPT})`);
        }
        tx.delete(authStateTable).run();
      });
      this.linked = false;
      this.logger.info({ reason }, 'Auth state archived and cleared');
    } catch (err) {
      this.logger.error({ err }, 'Failed to clear auth state');
    }
  }

  /**
   * Undo the last dropLogin(): put the newest archived login back and connect with it.
   * Works only while the phone still lists this device as linked; if it does not, WhatsApp
   * answers logged out and the login is dropped again. Returns false when nothing is archived.
   */
  async restoreArchivedLogin(): Promise<boolean> {
    if (this.destroyed) return false;
    const newest = this.db
      .select({ batch: authStateArchive.batch })
      .from(authStateArchive)
      .orderBy(sql`${authStateArchive.id} DESC`)
      .limit(1)
      .get();
    if (!newest) return false;

    this.cleanupSocket();
    this.db.transaction((tx) => {
      tx.delete(authStateTable).run();
      tx.run(sql`INSERT INTO auth_state (key, value, updated_at)
                 SELECT key, value, archived_at FROM auth_state_archive
                 WHERE batch = ${newest.batch}`);
      tx.delete(authStateArchive).where(eq(authStateArchive.batch, newest.batch)).run();
    });
    this.logger.info({ batch: newest.batch }, 'Archived login restored -- connecting');
    await this.connect();
    return true;
  }

  /** Remember the version that just connected, for after a restart. */
  private rememberVersion(version: WaVersion): void {
    this.setMeta(VERSION_META_KEY, JSON.stringify(version));
  }

  private seedVersionFromDb(): void {
    try {
      const saved = this.getMeta(VERSION_META_KEY);
      if (saved) seedLastGoodVersion(JSON.parse(saved));
    } catch {
      // No saved version: the lookup has other sources
    }
  }

  private getMeta(key: string): string | null {
    try {
      const row = this.db.select().from(sessionMeta).where(eq(sessionMeta.key, key)).get();
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  private setMeta(key: string, value: string): void {
    try {
      this.db
        .insert(sessionMeta)
        .values({ key, value })
        .onConflictDoUpdate({ target: sessionMeta.key, set: { value } })
        .run();
    } catch (err) {
      this.logger.debug({ err, key }, 'Could not save session metadata');
    }
  }

  private clearMeta(key: string): void {
    try {
      this.db.delete(sessionMeta).where(eq(sessionMeta.key, key)).run();
    } catch (err) {
      this.logger.debug({ err, key }, 'Could not clear session metadata');
    }
  }

  /**
   * Clean up the current socket without clearing auth state.
   */
  private cleanupSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners('connection.update');
        this.sock.ev.removeAllListeners('creds.update');
        this.sock.end(undefined);
      } catch {
        // Socket may already be closed
      }
      this.sock = null;
    }
  }

  /**
   * Register a callback that runs every time the connection opens.
   * This includes initial connection and all reconnections.
   *
   * Use this to attach event listeners (like delivery status tracking)
   * that need to be re-attached on every new socket instance.
   */
  onConnected(cb: (sock: ReturnType<typeof makeWASocket>) => void): void {
    this.connectedCallbacks.push(cb);
  }

  /**
   * Get the underlying Baileys socket for sending messages.
   * Returns null if not connected.
   */
  /** What this account's login keeps about people and groups, to forget them on request. */
  signalKeys(): SignalKeyAccess {
    return createSignalKeyAccess(this.db, this.masterKey, () => this.sock);
  }

  getSocket(): ReturnType<typeof makeWASocket> | null {
    return this.sock;
  }

  /**
   * Force-reset: clear auth state and start fresh QR pairing.
   * Used by admin API when a tenant is stuck in a reconnect loop.
   */
  async forceResetToPairing(): Promise<void> {
    if (this.destroyed) return;
    this.cleanupSocket();
    this.dropLogin('reset');
    this.downSince = null;
    this.downAnnounced = false;
    this.reconnectAttempt = 0;
    this.retryStartedAt = null;
    this.status = 'pairing';
    this.account = null;
    this.connectedAt = null;
    this.lastQrDataUrl = null;
    this.lastQrRaw = null;
    this.broadcast({ type: 'status', data: this.getHealth() });
    this.logger.info('Force-reset to pairing mode');
    await this.connect();
  }

  /**
   * Graceful shutdown: close socket and clear timers.
   */
  destroy(): void {
    this.destroyed = true;
    this.cleanupSocket();
    this.settlePairingReady(false);
    this.logger.info('ConnectionManager destroyed');
  }
}
