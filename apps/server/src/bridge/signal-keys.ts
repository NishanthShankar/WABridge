import { inArray, like, or, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { decrypt, encrypt } from '../crypto/vault.js';
import { authState, authStateArchive } from '../db/schema.js';

// Any drizzle handle on the account's database: only these two tables are used
type Database = BetterSQLite3Database<Record<string, unknown>>;

/**
 * What the WhatsApp login of an account keeps about one person or one group, and the way to
 * drop it: in the live login (auth_state) and in the copies kept of dropped logins
 * (auth_state_archive).
 *
 * About a person, by their phone number and their LIDs:
 *   lid-mapping-<phone>, lid-mapping-<lid>_reverse   which LID is which phone
 *   device-list-<phone|lid>                          their devices
 *   session-<phone|lid>_<n>.<device>                 the encryption session with each device
 *   tctoken-<lid>@lid                                a privacy token WhatsApp gave us for them
 *   sender-key-<group|status@broadcast>::<lid>_<n>::<device>
 *                                                    their key for a group or for their Status
 *   inside sender-key-memory-<group>                 that one of their devices has our key
 * About a group: sender-key-<group>::… (everyone's key for it) and sender-key-memory-<group>.
 *
 * WhatsApp rebuilds sessions, device lists and mappings by itself if they write again, so
 * dropping them loses nothing that is needed.
 */
export interface SignalKeyAccess {
  /**
   * This account's own phone number and LID (digits only), from the live login and from every
   * kept copy of a dropped one: a copy can be put back, so its own keys must never be forgotten.
   */
  ownIds(): string[];
  /** The person's LIDs (digits only) this login has seen, from the live login and the copies. */
  lidsOf(phone: string): string[];
  /** Drop what the login keeps about this person. */
  forgetPerson(phone: string, lids: string[]): SignalKeyCounts;
  /** Drop what the login keeps about this group. */
  forgetGroup(groupJid: string): SignalKeyCounts;
}

export interface SignalKeyCounts {
  /** Keys deleted from the live login */
  signalKeys: number;
  /** Keys deleted from copies of dropped logins */
  archivedSignalKeys: number;
  /** Entries dropped from "who has our group key" lists, live and archived */
  keyRecipients: number;
}

/** Kinds of key that are about one person, named with their phone number or LID. */
const PERSON_KEY_KINDS = [
  'lid-mapping-',
  'device-list-',
  'session-',
  'tctoken-',
  'sender-key-',
];

/**
 * The person a key is about, as the digits of their phone number or LID, read from the part
 * of the key that names them and nowhere else: an old-style group id holds its creator's
 * phone number ("919812345678-1600000000@g.us"), so matching the number anywhere in
 * sender-key-<group>::<member>::<device> would take every member's key for that group, ours
 * included. null for keys that are not about one person.
 */
export function personOfKey(key: string): string | null {
  if (key.startsWith('sender-key-memory-')) return null;
  const lead = (rest: string) => /^\d+/.exec(rest)?.[0] ?? null;
  if (key.startsWith('sender-key-')) {
    const parts = key.slice('sender-key-'.length).split('::');
    return parts.length === 3 ? lead(parts[1]) : null;
  }
  if (key.startsWith('lid-mapping-')) {
    const m = /^(\d+)(_reverse)?$/.exec(key.slice('lid-mapping-'.length));
    return m ? m[1] : null;
  }
  if (key.startsWith('device-list-')) {
    const m = /^(\d+)$/.exec(key.slice('device-list-'.length));
    return m ? m[1] : null;
  }
  // session-<user>[_<domain>].<device>
  if (key.startsWith('session-')) {
    const m = /^(\d+)(_\d+)?\.\d+$/.exec(key.slice('session-'.length));
    return m ? m[1] : null;
  }
  // tctoken-<user>@<server>
  if (key.startsWith('tctoken-')) {
    const m = /^(\d+)(:\d+)?@[a-z.]+$/.exec(key.slice('tctoken-'.length));
    return m ? m[1] : null;
  }
  return null;
}

function isPersonKey(key: string, tokens: string[]): boolean {
  const who = personOfKey(key);
  return who !== null && tokens.includes(who);
}

/** The user part of a JID: "919812345678:3@s.whatsapp.net" -> "919812345678" */
function userOf(jid: string): string {
  return jid.split('@')[0].split(':')[0];
}

type Table = typeof authState | typeof authStateArchive;

export function createSignalKeyAccess(
  db: Database,
  masterKey: string,
  /** The live socket, if any: its in-memory LID cache is cleared too */
  getSocket: () => unknown,
): SignalKeyAccess {
  const read = (value: string): unknown =>
    JSON.parse(decrypt(value, masterKey));

  /** Rows of a table whose key starts with one of these */
  const rowsLike = (table: Table, prefixes: string[]) =>
    db
      .select({
        key: table.key,
        value: table.value,
        ...('id' in table ? { id: table.id } : {}),
      })
      .from(table as typeof authState)
      .where(or(...prefixes.map((p) => like(table.key, `${p}%`))))
      .all() as Array<{ key: string; value: string; id?: number }>;

  const deleteRows = (
    table: Table,
    rows: Array<{ key: string; id?: number }>,
  ): number => {
    if (rows.length === 0) return 0;
    if (table === authStateArchive) {
      const ids = rows.map((r) => r.id as number);
      return db
        .delete(authStateArchive)
        .where(inArray(authStateArchive.id, ids))
        .run().changes;
    }
    return db
      .delete(authState)
      .where(
        inArray(
          authState.key,
          rows.map((r) => r.key),
        ),
      )
      .run().changes;
  };

  /**
   * In each "who has our key" list of a group (or only those of the groups named), drop the
   * entries for these people. Returns entries dropped.
   */
  const pruneKeyRecipients = (table: Table, tokens: string[]): number => {
    let dropped = 0;
    for (const row of rowsLike(table, ['sender-key-memory-'])) {
      let memory: Record<string, unknown>;
      try {
        memory = read(row.value) as Record<string, unknown>;
      } catch {
        continue; // unreadable: leave it
      }
      if (!memory || typeof memory !== 'object') continue;
      const kept: Record<string, unknown> = {};
      let removed = 0;
      for (const [jid, v] of Object.entries(memory)) {
        if (tokens.includes(userOf(jid))) removed++;
        else kept[jid] = v;
      }
      if (removed === 0) continue;
      dropped += removed;
      const value = encrypt(JSON.stringify(kept), masterKey);
      if (table === authStateArchive)
        db.update(authStateArchive)
          .set({ value })
          .where(sql`${authStateArchive.id} = ${row.id}`)
          .run();
      else
        db.update(authState)
          .set({ value, updatedAt: new Date() })
          .where(sql`${authState.key} = ${row.key}`)
          .run();
    }
    return dropped;
  };

  return {
    ownIds() {
      const ids = new Set<string>();
      for (const table of [authState, authStateArchive] as Table[]) {
        for (const row of rowsLike(table, ['creds'])) {
          if (row.key !== 'creds') continue;
          try {
            const me = (
              read(row.value) as { me?: { id?: string; lid?: string } }
            )?.me;
            for (const jid of [me?.id, me?.lid])
              if (jid && /^\d+$/.test(userOf(jid))) ids.add(userOf(jid));
          } catch {
            // unreadable: nothing learned
          }
        }
      }
      return [...ids];
    },

    lidsOf(phone) {
      const lids = new Set<string>();
      for (const table of [authState, authStateArchive] as Table[]) {
        for (const row of rowsLike(table, [`lid-mapping-${phone}`])) {
          if (row.key !== `lid-mapping-${phone}`) continue;
          try {
            const lid = read(row.value);
            if (typeof lid === 'string' && /^\d+$/.test(userOf(lid)))
              lids.add(userOf(lid));
          } catch {
            // unreadable: nothing learned
          }
        }
      }
      return [...lids];
    },

    forgetPerson(phone, lids) {
      const tokens = [phone, ...lids].filter((t) => /^\d{5,20}$/.test(t));
      if (tokens.length === 0)
        return { signalKeys: 0, archivedSignalKeys: 0, keyRecipients: 0 };
      const counts = db.transaction(() => {
        const live = rowsLike(authState, PERSON_KEY_KINDS).filter((r) =>
          isPersonKey(r.key, tokens),
        );
        const archived = rowsLike(authStateArchive, PERSON_KEY_KINDS).filter(
          (r) => isPersonKey(r.key, tokens),
        );
        return {
          signalKeys: deleteRows(authState, live),
          archivedSignalKeys: deleteRows(authStateArchive, archived),
          keyRecipients:
            pruneKeyRecipients(authState, tokens) +
            pruneKeyRecipients(authStateArchive, tokens),
        };
      });
      // The WhatsApp library keeps LID <-> phone pairs in memory too
      const cache = (
        getSocket() as {
          signalRepository?: {
            lidMapping?: { mappingCache?: { delete(k: string): unknown } };
          };
        } | null
      )?.signalRepository?.lidMapping?.mappingCache;
      if (cache) {
        cache.delete(`pn:${phone}`);
        for (const lid of lids) cache.delete(`lid:${lid}`);
      }
      return counts;
    },

    forgetGroup(groupJid) {
      if (!groupJid.endsWith('@g.us'))
        return { signalKeys: 0, archivedSignalKeys: 0, keyRecipients: 0 };
      const prefixes = [
        `sender-key-${groupJid}::`,
        `sender-key-memory-${groupJid}`,
      ];
      const exact = (r: { key: string }) =>
        r.key.startsWith(prefixes[0]) || r.key === prefixes[1];
      return db.transaction(() => ({
        signalKeys: deleteRows(
          authState,
          rowsLike(authState, prefixes).filter(exact),
        ),
        archivedSignalKeys: deleteRows(
          authStateArchive,
          rowsLike(authStateArchive, prefixes).filter(exact),
        ),
        keyRecipients: 0,
      }));
    },
  };
}
