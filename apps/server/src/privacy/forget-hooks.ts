import type makeWASocket from '@whiskeysockets/baileys';
import type { createDatabase } from '../db/client.js';

type Database = ReturnType<typeof createDatabase>;
type WASocket = ReturnType<typeof makeWASocket>;

/** Who is being forgotten. */
export interface ForgetPerson {
  /** Phone number, digits only: 919812345678 */
  phone: string;
  /** Their LIDs this account has seen, digits only */
  lids: string[];
  /** Every JID they are known by: phone@s.whatsapp.net and lid@lid */
  jids: string[];
}

/** What an extension gets to forget with. */
export interface ForgetContext {
  /** The account's database on disk */
  db: Database;
  /** The disk database, then the account's in-memory private database if it has one */
  dbs: Database[];
  sock: WASocket | null;
}

/** Counts of what an extension removed, by kind. */
export type ForgetCounts = Record<string, number>;

/**
 * An extension's part of POST /api/forget: remove what it keeps about one person, or about
 * one group chat. Each returns a count per kind removed (zeros when there was nothing).
 */
export interface ForgetHook {
  person?(
    ctx: ForgetContext,
    who: ForgetPerson,
  ): ForgetCounts | Promise<ForgetCounts>;
  group?(
    ctx: ForgetContext,
    groupJid: string,
  ): ForgetCounts | Promise<ForgetCounts>;
}

const hooks: Array<{ name: string; hook: ForgetHook }> = [];

export function registerForgetHook(name: string, hook: ForgetHook): void {
  if (!hooks.some((h) => h.hook === hook)) hooks.push({ name, hook });
}

export function forgetHooks(): ReadonlyArray<{
  name: string;
  hook: ForgetHook;
}> {
  return hooks;
}

/** For tests: forget every hook. */
export function clearForgetHooks(): void {
  hooks.length = 0;
}
