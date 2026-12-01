import {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} from '@whiskeysockets/baileys';
import type { Logger } from 'pino';

/**
 * Which WhatsApp Web version to present when connecting.
 *
 * WhatsApp refuses clients below a moving minimum version (disconnect code 405). The version
 * is therefore looked up fresh, from the most direct source first:
 *
 *   1. web.whatsapp.com itself (what the real web client is running right now)
 *   2. the constant in the Baileys repository (lags until someone merges a bump)
 *   3. the last version this server connected with
 *   4. the version bundled with the installed Baileys
 *
 * A version WhatsApp has just refused is skipped for a while, so the next attempt tries the
 * next source instead of repeating the refusal. The answer is shared by every account in the
 * process and cached briefly: many accounts reconnecting at once make one lookup, not many.
 */

export type WaVersion = [number, number, number];
export type WaVersionSource = 'wa-web' | 'baileys-repo' | 'last-good' | 'bundled';
export interface ResolvedWaVersion {
  version: WaVersion;
  source: WaVersionSource;
}

const CACHE_MS = 10 * 60 * 1000;
const REJECTED_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

let cached: (ResolvedWaVersion & { at: number }) | null = null;
let inflight: Promise<ResolvedWaVersion> | null = null;
let lastGood: WaVersion | null = null;
const rejected = new Map<string, number>();

const keyOf = (v: WaVersion) => v.join('.');

function isRejected(v: WaVersion): boolean {
  const at = rejected.get(keyOf(v));
  if (at === undefined) return false;
  if (Date.now() - at > REJECTED_MS) {
    rejected.delete(keyOf(v));
    return false;
  }
  return true;
}

function asVersion(v: unknown): WaVersion | null {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n))
    ? (v as WaVersion)
    : null;
}

/** A lookup that hangs must not hold up every reconnect. */
function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('version lookup timed out')),
      FETCH_TIMEOUT_MS,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function lookUp(logger: Logger): Promise<ResolvedWaVersion> {
  const candidates: ResolvedWaVersion[] = [];
  let bundled: WaVersion | null = null;

  const sources: Array<[WaVersionSource, () => Promise<{ version: unknown; isLatest: boolean }>]> = [
    ['wa-web', () => fetchLatestWaWebVersion({})],
    ['baileys-repo', () => fetchLatestBaileysVersion()],
  ];
  for (const [source, fetchIt] of sources) {
    try {
      const res = await withTimeout(fetchIt());
      const version = asVersion(res.version);
      if (!version) continue;
      if (!res.isLatest) {
        // The lookup failed inside Baileys, which then answers with its bundled version
        bundled = bundled ?? version;
        continue;
      }
      candidates.push({ version, source });
      if (!isRejected(version)) return { version, source };
    } catch (err) {
      logger.warn({ source, err: (err as Error).message }, 'WA Web version lookup failed');
    }
  }

  if (lastGood) candidates.push({ version: lastGood, source: 'last-good' });
  if (bundled) candidates.push({ version: bundled, source: 'bundled' });

  const usable = candidates.find((c) => !isRejected(c.version));
  if (usable) return usable;
  // Everything known has been refused recently. Offer the newest: it is the likeliest to pass.
  const newest = [...candidates].sort((a, b) => b.version[2] - a.version[2])[0];
  if (newest) return newest;
  throw new Error('No WhatsApp Web version available');
}

/** The version to connect with. Never refetches more often than the cache allows. */
export function resolveWaVersion(logger: Logger): Promise<ResolvedWaVersion> {
  if (cached && Date.now() - cached.at < CACHE_MS && !isRejected(cached.version)) {
    return Promise.resolve({ version: cached.version, source: cached.source });
  }
  if (!inflight) {
    const mine: Promise<ResolvedWaVersion> = lookUp(logger)
      .then((res) => {
        cached = { ...res, at: Date.now() };
        return res;
      })
      .finally(() => {
        if (inflight === mine) inflight = null;
      });
    inflight = mine;
  }
  return inflight;
}

/** WhatsApp refused this version (405). The next lookup will try another source. */
export function reportVersionRejected(version: WaVersion): void {
  rejected.set(keyOf(version), Date.now());
  if (cached && keyOf(cached.version) === keyOf(version)) cached = null;
}

/** A connection opened with this version: remember it as a fallback. */
export function reportVersionAccepted(version: WaVersion): void {
  rejected.delete(keyOf(version));
  lastGood = version;
}

/** Offer a version that worked before a restart. Never replaces a newer one. */
export function seedLastGoodVersion(version: unknown): void {
  const v = asVersion(version);
  if (v && (!lastGood || v[2] > lastGood[2])) lastGood = v;
}

/** For tests. */
export function resetWaVersionState(): void {
  cached = null;
  inflight = null;
  lastGood = null;
  rejected.clear();
}
