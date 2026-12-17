import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createScrubbedLogger,
  installConsoleGuard,
  scrubString,
  scrubValue,
} from '../scrub.js';

/** A logger writing to memory, scrubbed like the server's. */
function capture() {
  const lines: string[] = [];
  const out = new Writable({
    write(chunk, _enc, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const logger = createScrubbedLogger({ level: 'info' }, out);
  return { logger, text: () => lines.join('') };
}

describe('scrubString', () => {
  it('hides JIDs of people, bare numbers and old group ids; keeps group and message ids', () => {
    expect(scrubString('from 919800000001:12@s.whatsapp.net')).toBe(
      'from <jid>',
    );
    expect(scrubString('lid 123456789012345@lid ok')).toBe('lid <jid> ok');
    expect(scrubString('phone=919800000001 or +919800000001')).toBe(
      'phone=<number> or <number>',
    );
    expect(scrubString('group 919800000001-1600000000@g.us')).toBe(
      'group <group>',
    );
    expect(scrubString('group 120363400000000001@g.us')).toBe(
      'group 120363400000000001@g.us',
    );
    expect(scrubString('status 3EB0919800000001AB and status@broadcast')).toBe(
      'status 3EB0919800000001AB and status@broadcast',
    );
    expect(scrubString('/api/contact-check/919800000001')).toBe(
      '/api/contact-check/<number>',
    );
  });
});

describe('scrubValue', () => {
  it('hides names and text, reduces bytes and stanzas, keeps the shape', () => {
    const out = scrubValue({
      jid: '919800000001@s.whatsapp.net',
      pushName: 'Someone',
      text: 'hello',
      key: Buffer.from('secret'),
      json: { type: 'Buffer', data: [1, 2, 3] },
      node: {
        tag: 'notification',
        attrs: { from: '123456789012345@lid', type: 'mex' },
        content: [
          { tag: 'update', attrs: {}, content: Buffer.from('status text') },
        ],
      },
      count: 3,
      at: 1_796_409_553_000,
    });
    expect(out).toEqual({
      jid: '<jid>',
      pushName: '<hidden>',
      text: '<hidden>',
      key: '<bytes:6>',
      json: '<bytes:3>',
      node: {
        tag: 'notification',
        attrs: { from: '<jid>', type: 'mex' },
        content: ['<update>'],
      },
      count: 3,
      at: 1_796_409_553_000,
    });
  });

  it('keeps an error readable without what it quotes', () => {
    const out = scrubValue(
      new Error('no session for 919800000001@s.whatsapp.net'),
    ) as {
      type: string;
      message: string;
    };
    expect(out.type).toBe('Error');
    expect(out.message).toBe('no session for <jid>');
  });

  it('names a class instance instead of printing it', () => {
    class SessionEntry {
      privKey = Buffer.from('k');
    }
    expect(scrubValue({ session: new SessionEntry() })).toEqual({
      session: '<SessionEntry>',
    });
  });
});

describe('scrubbed logger', () => {
  it('scrubs the object, the message and a child logger’s bindings', () => {
    const { logger, text } = capture();
    logger
      .child({ jid: '919800000001@s.whatsapp.net', tenant: 'abc' })
      .child({ module: 'x' })
      .info({ phone: '919800000001' }, 'message from 919800000002');
    const line = text();
    expect(line).not.toMatch(/91980000000[12]/);
    expect(line).toContain('"tenant":"abc"');
    expect(line).toContain('message from <number>');
  });
});

describe('installConsoleGuard', () => {
  it('prints strings scrubbed and never an object', () => {
    const printed: unknown[][] = [];
    const fake = {
      log: (...a: unknown[]) => printed.push(a),
      info: (...a: unknown[]) => printed.push(a),
      warn: (...a: unknown[]) => printed.push(a),
      error: (...a: unknown[]) => printed.push(a),
      debug: (...a: unknown[]) => printed.push(a),
      trace: (...a: unknown[]) => printed.push(a),
    } as unknown as Console;
    installConsoleGuard(fake);
    fake.info('Closing session:', { privKey: Buffer.from('k') });
    fake.error('Session error:', new Error('bad mac for 919800000001'));
    expect(printed).toEqual([
      ['Closing session:', '<object>'],
      ['Session error:', 'Error: bad mac for <number>'],
    ]);
  });
});

describe('numbers in other places', () => {
  it('hides a JID used as a key, and numbers written with spaces or dashes', () => {
    expect(
      scrubValue({
        '919800000001@s.whatsapp.net': 1,
        '123450000000001:2@lid': 2,
      }),
    ).toEqual({ '<jid>': 1, '<jid>#2': 2 });
    expect(
      scrubString('call +91 98000 00001 or 98000-00001 or +1-415-555-0100'),
    ).toBe('call <number> or <number> or <number>');
    expect(scrubString('at 2026-12-14 02:44:01, 3 of 12')).toBe(
      'at 2026-12-14 02:44:01, 3 of 12',
    );
  });
});
