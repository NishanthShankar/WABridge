import { z } from 'zod';

export const configSchema = z.object({
  port: z.number().default(4000),
  host: z.string().default('0.0.0.0'),
  encryption_key: z.string().min(16).optional(),
  api_key: z.string().min(16).optional(),
  log_level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  whatsapp: z
    .object({
      // The linked device's name on the phone. Leave unset for a standard browser identity
      // (Chrome on Mac OS, the Baileys default). Read when a number is paired; changing it
      // does not rename a number that is already linked.
      browser_name: z.string().min(1).optional(),
      mark_online: z.boolean().default(false),
      // An unlinked number shows QR codes only this long after somebody asks to pair it
      pairing_window_minutes: z.number().min(1).default(10),
    })
    .default({}),
  reconnect: z
    .object({
      // After this long without a connection, retries slow down to slow_delay_ms.
      // They never stop, and the saved login is never deleted for being offline.
      max_retry_minutes: z.number().default(30),
      base_delay_ms: z.number().default(1000),
      max_delay_ms: z.number().default(60000),
      slow_delay_ms: z.number().default(300000),
      // connection.down is sent to catch-all webhooks after this long without a connection
      alert_after_minutes: z.number().min(0).default(10),
    })
    .default({}),
  rate_limit: z
    .object({
      daily_cap: z.number().min(1).default(30),
      min_delay_ms: z.number().default(2000),
      max_delay_ms: z.number().default(8000),
      warn_threshold_pct: z.number().min(0).max(100).default(80),
    })
    .default({}),
  groups: z
    .object({
      /** Groups this account may create per day (IST). Creating groups fast is a ban signal. */
      create_daily_cap: z.number().min(0).default(5),
    })
    .default({}),
  scheduling: z
    .object({
      default_send_hour: z.number().min(0).max(23).default(9),
      birthday_message: z.string().default('Happy Birthday {{name}}! Wishing you a wonderful day.'),
      retention_days: z.number().min(0).default(90),
    })
    .default({}),
  valkey: z
    .object({
      host: z.string().default('localhost'),
      port: z.number().default(6379),
      password: z.string().optional(),
    })
    .default({}),
  admin: z
    .object({
      api_key: z.string().min(16),
    })
    .optional(),
  /**
   * Optional extension packages to load, each with its own options:
   *   extensions:
   *     "@acme/wabridge-extra": { some_option: 1 }
   * See src/extensions.ts.
   */
  extensions: z.record(z.record(z.unknown())).default({}),
  /**
   * Public base URL used when building shareable URLs (e.g. pairing tokens).
   * Example: "https://wabridge.co.in". If unset, admin endpoints that would
   * include such a URL will return null for the URL field.
   */
  public_base_url: z.string().url().optional(),
  /**
   * Browser origins allowed to read GET /api/health from another site (CORS), e.g. a
   * status page. Exact origins, or "https://*.example.com" for any subdomain.
   * Empty: no cross-site reads (server-to-server calls are not affected).
   */
  cors: z
    .object({
      health_origins: z.array(z.string().min(1)).default([]),
    })
    .default({}),
});

export type AppConfig = z.infer<typeof configSchema>;
