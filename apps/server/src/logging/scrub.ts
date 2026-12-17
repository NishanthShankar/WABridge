import pino, {
  type DestinationStream,
  type Logger,
  type LoggerOptions,
} from 'pino';

/**
 * Nothing that names a person goes into a log line: no phone number, no LID, no profile name,
 * no message text, no raw bytes and no encryption keys.
 *
 * Every logger the server makes (its own, every child, the WhatsApp library's) goes through
 * scrubValue, and so does console output (installConsoleGuard), where the Signal library
 * prints whole sessions, private keys included.
 *
 * What stays: tenant ids, group ids (120363…@g.us: a group, not a person), message ids,
 * Status ids, counts, reasons, error names.
 */

/** A person's JID, with or without a device: 919812345678:3@s.whatsapp.net, 1234@lid, … */
const PERSON_JID =
  /(?<![\w.])\+?\d{3,20}(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid|hosted(?:\.lid)?)\b/g;
/** Old-style group ids carry their creator's phone: 919812345678-1600000000@g.us */
const OLD_GROUP = /(?<![\w.])\d{6,20}-\d{6,20}@g\.us\b/g;
/** A bare phone number (10 to 15 digits) not inside a longer word or number */
const BARE_NUMBER = /(?<![\dA-Za-z])\+?\d{10,15}(?!\d|@g\.us)/g;
/**
 * A number written with spaces or dashes: "+91 98123 45678", "+1-415-555-0100", "98123 45678".
 * Only with a leading + or as two groups of five, so dates and times are left alone.
 */
const SPACED_NUMBER =
  /(?<![\dA-Za-z+])(?:\+\d{1,4}(?:[ -]\d{1,5}){2,5}|\d{5}[ -]\d{5})(?![\dA-Za-z])/g;

/** Fields that only ever hold a person's name or a message's content. */
const HIDDEN_FIELDS = new Set([
  'pushName',
  'notify',
  'verifiedName',
  'verifiedBizName',
  'text',
  'caption',
  'conversation',
  'body',
  'content',
  'vcard',
  'displayName',
]);

const MAX_DEPTH = 6;
const MAX_ITEMS = 40;

export function scrubString(s: string): string {
  return s
    .replace(PERSON_JID, '<jid>')
    .replace(OLD_GROUP, '<group>')
    .replace(SPACED_NUMBER, '<number>')
    .replace(BARE_NUMBER, '<number>');
}

function isBytes(v: unknown): v is { length?: number; byteLength?: number } {
  if (v instanceof Uint8Array || v instanceof ArrayBuffer) return true;
  return (
    !!v &&
    typeof v === 'object' &&
    (v as { type?: unknown }).type === 'Buffer' &&
    Array.isArray((v as { data?: unknown }).data)
  );
}

function byteCount(v: unknown): number {
  if (v instanceof Uint8Array) return v.length;
  if (v instanceof ArrayBuffer) return v.byteLength;
  return ((v as { data: unknown[] }).data ?? []).length;
}

/** A WhatsApp protocol stanza: only its tag, its attributes and the tags under it. */
function isStanza(
  v: object,
): v is { tag: unknown; attrs?: unknown; content?: unknown } {
  return 'tag' in v && 'attrs' in v;
}

export function scrubValue(
  v: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof v === 'string') return scrubString(v);
  // Numbers are kept: a phone number is always a string here, and a number is a time or a count
  if (v === null || typeof v !== 'object') return v;
  if (isBytes(v)) return `<bytes:${byteCount(v)}>`;
  if (seen.has(v)) return '<circular>';
  seen.add(v);
  if (v instanceof Error) {
    const out: Record<string, unknown> = {
      type: v.name,
      message: scrubString(v.message ?? ''),
    };
    if (v.stack) out.stack = scrubString(v.stack);
    const code = (v as { code?: unknown }).code;
    if (code !== undefined) out.code = scrubValue(code, depth + 1, seen);
    return out;
  }
  if (depth >= MAX_DEPTH) return '<deep>';
  if (Array.isArray(v)) {
    const items = v
      .slice(0, MAX_ITEMS)
      .map((x) => scrubValue(x, depth + 1, seen));
    if (v.length > MAX_ITEMS) items.push(`<${v.length - MAX_ITEMS} more>`);
    return items;
  }
  if (v instanceof Map || v instanceof Set)
    return `<${v.constructor.name}:${v.size}>`;
  if (isStanza(v)) {
    const content = v.content;
    return {
      tag: scrubValue(v.tag, depth + 1, seen),
      attrs: scrubValue(v.attrs, depth + 1, seen),
      content: Array.isArray(content)
        ? content.map((c) =>
            c && typeof c === 'object' && 'tag' in c
              ? `<${String((c as { tag: unknown }).tag)}>`
              : '<data>',
          )
        : content == null
          ? undefined
          : '<data>',
    };
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    // A class instance (a Signal session, a socket…): its name only
    const name = (v as { constructor?: { name?: string } }).constructor?.name;
    if (name && name !== 'Object') return `<${name}>`;
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) {
    // Maps keyed by JID ("who has our key") name people in their keys: hide them, keeping
    // one entry each
    let key = scrubString(k);
    if (key !== k && key in out) {
      let n = 2;
      while (`${key}#${n}` in out) n++;
      key = `${key}#${n}`;
    }
    out[key] =
      HIDDEN_FIELDS.has(k) && val != null && val !== ''
        ? '<hidden>'
        : scrubValue(val, depth + 1, seen);
  }
  return out;
}

/** Options that make a pino logger scrub every line, its children's included. */
export function scrubbingOptions(): Pick<
  LoggerOptions,
  'hooks' | 'formatters'
> {
  return {
    hooks: {
      logMethod(args, method) {
        const clean = (args as unknown[]).map((a) =>
          scrubValue(a),
        ) as Parameters<typeof method>;
        return method.apply(this, clean);
      },
    },
    formatters: {
      bindings: (b) => scrubValue(b) as Record<string, unknown>,
    },
  };
}

/** Children inherit the hooks, but their bindings are not passed through them: scrub those here. */
function scrubChildren(logger: Logger): Logger {
  // pino's own child(), called on whichever logger it is asked of: children inherit this
  // override through their prototype, so it is set once, on the root
  const child = logger.child;
  logger.child = function (this: Logger, bindings, options) {
    return child.call(this, scrubValue(bindings) as typeof bindings, options);
  } as Logger['child'];
  return logger;
}

/** A pino logger whose every line (and every child's) is scrubbed. */
export function createScrubbedLogger(
  options: LoggerOptions = {},
  destination?: DestinationStream,
): Logger {
  const opts = { ...options, ...scrubbingOptions() };
  return scrubChildren(destination ? pino(opts, destination) : pino(opts));
}

let guarded = false;

/**
 * Console output goes through the same scrubbing, and objects are never printed whole.
 *
 * The Signal library under the WhatsApp library prints "Closing session: SessionEntry {…}" and
 * the like with console.info: whole sessions, private keys included. Here a string is
 * scrubbed, an error is reduced to its name and scrubbed message, and any other object is
 * left out.
 */
export function installConsoleGuard(target: Console = console): void {
  if (guarded && target === console) return;
  if (target === console) guarded = true;
  for (const name of [
    'log',
    'info',
    'warn',
    'error',
    'debug',
    'trace',
  ] as const) {
    const original = target[name].bind(target);
    target[name] = (...args: unknown[]) => {
      const parts = args.map((a) => {
        if (typeof a === 'string') return scrubString(a);
        if (typeof a === 'number' || typeof a === 'boolean' || a == null)
          return String(a);
        if (a instanceof Error)
          return `${a.name}: ${scrubString(a.message ?? '')}`;
        return '<object>';
      });
      original(...parts);
    };
  }
}
