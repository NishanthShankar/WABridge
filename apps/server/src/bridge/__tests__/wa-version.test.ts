import { beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';

const h = vi.hoisted(() => ({
  waWeb: vi.fn(),
  repo: vi.fn(),
}));

vi.mock('@whiskeysockets/baileys', () => ({
  fetchLatestWaWebVersion: h.waWeb,
  fetchLatestBaileysVersion: h.repo,
}));

import {
  reportVersionAccepted,
  reportVersionRejected,
  resetWaVersionState,
  resolveWaVersion,
  seedLastGoodVersion,
} from '../wa-version.js';

const logger = pino({ level: 'silent' });
const live = (n: number) => ({ version: [2, 3000, n], isLatest: true });
/** What Baileys answers when its lookup fails: the bundled version, isLatest false. */
const failed = (n: number) => ({ version: [2, 3000, n], isLatest: false });

beforeEach(() => {
  resetWaVersionState();
  h.waWeb.mockReset();
  h.repo.mockReset();
});

describe('resolveWaVersion', () => {
  it('prefers what web.whatsapp.com is running and does not ask the Baileys repo', async () => {
    h.waWeb.mockResolvedValue(live(900));
    h.repo.mockResolvedValue(live(800));
    expect(await resolveWaVersion(logger)).toEqual({ version: [2, 3000, 900], source: 'wa-web' });
    expect(h.repo).not.toHaveBeenCalled();
  });

  it('is looked up once for many callers and then cached', async () => {
    h.waWeb.mockResolvedValue(live(900));
    await Promise.all([resolveWaVersion(logger), resolveWaVersion(logger), resolveWaVersion(logger)]);
    await resolveWaVersion(logger);
    expect(h.waWeb).toHaveBeenCalledTimes(1);
  });

  it('falls back to the Baileys repo when web.whatsapp.com cannot be read', async () => {
    h.waWeb.mockResolvedValue(failed(100));
    h.repo.mockResolvedValue(live(800));
    expect(await resolveWaVersion(logger)).toEqual({
      version: [2, 3000, 800],
      source: 'baileys-repo',
    });
  });

  it('a refused version is skipped: the next lookup uses the next source', async () => {
    h.waWeb.mockResolvedValue(live(900));
    h.repo.mockResolvedValue(live(950));
    const first = await resolveWaVersion(logger);
    reportVersionRejected(first.version);
    expect(await resolveWaVersion(logger)).toEqual({
      version: [2, 3000, 950],
      source: 'baileys-repo',
    });
  });

  it('with both lookups failing, uses the last version that connected over the bundled one', async () => {
    h.waWeb.mockRejectedValue(new Error('offline'));
    h.repo.mockResolvedValue(failed(100));
    reportVersionAccepted([2, 3000, 700]);
    expect(await resolveWaVersion(logger)).toEqual({ version: [2, 3000, 700], source: 'last-good' });
  });

  it('with nothing else, uses the bundled version', async () => {
    h.waWeb.mockResolvedValue(failed(100));
    h.repo.mockResolvedValue(failed(100));
    expect(await resolveWaVersion(logger)).toEqual({ version: [2, 3000, 100], source: 'bundled' });
  });

  it('when every known version was refused, offers the newest rather than nothing', async () => {
    h.waWeb.mockResolvedValue(live(900));
    h.repo.mockResolvedValue(live(800));
    seedLastGoodVersion([2, 3000, 700]);
    for (const n of [900, 800, 700]) reportVersionRejected([2, 3000, n]);
    expect((await resolveWaVersion(logger)).version).toEqual([2, 3000, 900]);
  });

  it('a seeded version never replaces a newer one', async () => {
    h.waWeb.mockRejectedValue(new Error('offline'));
    h.repo.mockRejectedValue(new Error('offline'));
    reportVersionAccepted([2, 3000, 700]);
    seedLastGoodVersion([2, 3000, 600]);
    seedLastGoodVersion('garbage');
    expect((await resolveWaVersion(logger)).version).toEqual([2, 3000, 700]);
  });
});
