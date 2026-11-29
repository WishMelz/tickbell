import type { D1Database } from '@cloudflare/workers-types';

const REQUIRED_TABLES = [
  'settings',
  'proxies',
  'channels',
  'reminders',
  'reminder_channels',
  'deliveries',
  'delivery_receipts',
] as const;

/**
 * Idempotent Cloudflare D1 baseline schema, kept in lockstep with `migrations/d1/0001_init.sql`
 * (verified by `apps/worker/test/worker.test.ts`).
 *
 * Allows zero-config Cloudflare Deploy Button and direct Git repository imports (`npx wrangler deploy`)
 * where Wrangler auto-provisions an empty D1 database without executing CLI migration scripts.
 */
export const D1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `INSERT OR IGNORE INTO settings (key, value, updated_at)
VALUES
  ('global_timezone', 'UTC', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('session_generation', '', CAST(strftime('%s', 'now') AS INTEGER) * 1000)`,
  `CREATE TABLE IF NOT EXISTS proxies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  protocol TEXT NOT NULL CHECK (protocol IN ('http', 'https', 'socks5')),
  host TEXT NOT NULL CHECK (length(host) BETWEEN 1 AND 255),
  port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  username TEXT NOT NULL DEFAULT '' CHECK (length(username) <= 128),
  password TEXT NOT NULL DEFAULT '' CHECK (length(password) <= 256),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 64),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  config TEXT CHECK (config IS NULL OR json_valid(config)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  proxy_id TEXT REFERENCES proxies(id) ON DELETE SET NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_channels_type ON channels (type, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_channels_proxy ON channels (proxy_id)`,
  `CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  content TEXT NOT NULL DEFAULT '' CHECK (length(content) <= 4000),
  content_html TEXT,
  category TEXT NOT NULL DEFAULT '' CHECK (length(category) <= 80),
  tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
  timezone TEXT,
  starts_at INTEGER NOT NULL,
  is_repeating INTEGER NOT NULL DEFAULT 0 CHECK (is_repeating IN (0, 1)),
  repeat_every INTEGER CHECK (repeat_every IS NULL OR repeat_every BETWEEN 1 AND 9999),
  repeat_unit TEXT CHECK (repeat_unit IS NULL OR repeat_unit IN ('minute', 'hour', 'day', 'month', 'year')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  next_run_at INTEGER NOT NULL,
  schedule_version INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (is_repeating = 0 AND repeat_every IS NULL AND repeat_unit IS NULL)
    OR
    (is_repeating = 1 AND repeat_every IS NOT NULL AND repeat_unit IS NOT NULL)
  )
)`,
  `CREATE INDEX IF NOT EXISTS idx_reminders_due
ON reminders (next_run_at)
WHERE enabled = 1 AND completed = 0 AND deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_reminders_category
ON reminders (category)
WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_reminders_list
ON reminders (next_run_at)
WHERE deleted_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS reminder_channels (
  reminder_id TEXT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE RESTRICT,
  PRIMARY KEY (reminder_id, channel_id)
)`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_channels_channel ON reminder_channels (channel_id)`,
  `CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  reminder_id TEXT NOT NULL REFERENCES reminders(id),
  scheduled_at INTEGER NOT NULL,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'retrying', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  http_status INTEGER,
  error TEXT,
  response_summary TEXT,
  sent_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (reminder_id, scheduled_at, channel_id)
)`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_created_at ON deliveries (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_reminder ON deliveries (reminder_id, scheduled_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON deliveries (next_retry_at) WHERE status = 'retrying'`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_pending ON deliveries (updated_at) WHERE status = 'pending'`,
  `CREATE TABLE IF NOT EXISTS delivery_receipts (
  reminder_id TEXT NOT NULL,
  scheduled_at INTEGER NOT NULL,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (reminder_id, scheduled_at, channel_id)
)`,
];

let schemaReady = false;
let inflight: Promise<void> | null = null;

export function resetD1SchemaCache(): void {
  schemaReady = false;
  inflight = null;
}

const BASELINE = '0001_init.sql';
const SOFT_DELETE = '0002_channel_soft_delete.sql';
// Match Wrangler's default D1 migration ledger, including its unique filename constraint.
const CREATE_LEDGER = `CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
)`;

// CREATE TABLE IF NOT EXISTS cannot detect a partially imported legacy table. Prepare a
// zero-row read of the required columns before adopting that database into Wrangler's ledger.
const CHECK_BASELINE = `SELECT s.key, s.value, s.updated_at,
  p.id, p.name, p.protocol, p.host, p.port, p.username, p.password, p.enabled, p.created_at, p.updated_at,
  c.id, c.name, c.type, c.enabled, c.config, c.created_at, c.updated_at, c.proxy_id,
  r.id, r.title, r.content, r.content_html, r.category, r.tags, r.timezone, r.starts_at, r.is_repeating,
  r.repeat_every, r.repeat_unit, r.enabled, r.completed, r.next_run_at, r.schedule_version, r.deleted_at, r.created_at, r.updated_at,
  rc.reminder_id, rc.channel_id, d.id, d.event_id, d.reminder_id, d.scheduled_at, d.channel_id, d.status,
  d.attempts, d.next_retry_at, d.http_status, d.error, d.response_summary, d.sent_at, d.created_at, d.updated_at,
  dr.reminder_id, dr.scheduled_at, dr.channel_id
  FROM settings s, proxies p, channels c, reminders r, reminder_channels rc, deliveries d, delivery_receipts dr LIMIT 0`;

async function initialize(db: D1Database): Promise<void> {
  const names = [...REQUIRED_TABLES, 'd1_migrations'];
  const tables = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names.map(() => '?').join(',')})`)
    .bind(...names).all<{ name: string }>();
  const present = new Set(tables.results.map((r) => r.name));
  const recorded = new Set<string>();
  if (present.has('d1_migrations')) {
    const rows = await db.prepare('SELECT name FROM d1_migrations WHERE name IN (?, ?)').bind(BASELINE, SOFT_DELETE).all<{ name: string }>();
    for (const row of rows.results) recorded.add(row.name);
  } else {
    await db.prepare(CREATE_LEDGER).run();
  }
  if (!recorded.has(BASELINE) || REQUIRED_TABLES.some((t) => !present.has(t))) {
    // All 0001 statements are idempotent (including index creation and seed data).
    try {
      await db.batch(D1_SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
    } catch {
      for (const sql of D1_SCHEMA_STATEMENTS) await db.prepare(sql).run();
    }
    await db.prepare(CHECK_BASELINE).all();
  }
  const record = (name: string) => db.prepare('INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)').bind(name);
  if (!recorded.has(BASELINE)) await record(BASELINE).run();

  const readColumn = async () => {
    const columns = await db.prepare('PRAGMA table_info(channels)').all<{ name: string; type: string; notnull: number }>();
    return columns.results.find((col) => col.name === 'deleted_at');
  };
  let column = await readColumn();
  if (!column) {
    try {
      // The non-idempotent ALTER must commit with its ledger entry, even if the Worker is interrupted.
      await db.batch([db.prepare('ALTER TABLE channels ADD COLUMN deleted_at INTEGER'), record(SOFT_DELETE)]);
      return;
    } catch (error) {
      if (!/duplicate column name/i.test(String(error))) throw error;
      // Another cold start or the CLI won the ALTER. Inspect its result before adopting it.
      column = await readColumn();
    }
  }
  if (column?.type.toUpperCase() !== 'INTEGER' || column.notnull !== 0) {
    throw new Error('channels.deleted_at must be a nullable INTEGER; refusing to record 0002');
  }
  if (!recorded.has(SOFT_DELETE)) await record(SOFT_DELETE).run();
}

/** Bootstrap or adopt a D1 database once per isolate; failures are retryable. */
export async function ensureD1Schema(db: D1Database | undefined): Promise<void> {
  if (!db) throw new Error('Cloudflare D1 binding "DB" is missing');
  if (schemaReady) return;
  inflight ??= initialize(db).then(() => { schemaReady = true; }).finally(() => { inflight = null; });
  return inflight;
}
