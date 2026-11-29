import { conflict, SETTING_CF_CRON_LEASE, type DbAdapter, type SqlStatement } from '@tickbell/core';

// A Cron invocation cannot run for more than 15 minutes. A terminated Worker may
// never reach finally; allow a further minute before another owner can take over.
const EXPIRED = `updated_at <= (unixepoch() - 16 * 60) * 1000`;
const leaseKey = SETTING_CF_CRON_LEASE;
const busy = () => conflict('定时投递尚未结束，本次未恢复数据，请稍后重试');

export async function runWorkerCron(db: DbAdapter, tick: () => Promise<unknown>): Promise<void> {
  const owner = crypto.randomUUID();
  const claim = await db.run({
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, unixepoch() * 1000)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          WHERE ${EXPIRED}`,
    params: [leaseKey, owner],
  });
  if (!claim.changes) return;
  try {
    await tick();
  } finally {
    await db.run({ sql: 'DELETE FROM settings WHERE key = ? AND value = ?', params: [leaseKey, owner] });
  }
}

export async function commitWorkerRestore(db: DbAdapter, statements: readonly SqlStatement[]): Promise<void> {
  // Waiting is only a convenience. The insert *inside the restore transaction* is
  // the barrier: a Cron starting after this read cannot race past the restore.
  for (let attempt = 0; ; attempt++) {
    const active = await db.first({
      sql: `SELECT 1 FROM settings WHERE key = ? AND NOT (${EXPIRED})`, params: [leaseKey],
    });
    if (!active) break;
    if (attempt >= 5) throw busy();
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  try {
    await db.batch([
      { sql: `DELETE FROM settings WHERE key = ? AND ${EXPIRED}`, params: [leaseKey] },
      { sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, 'restore', unixepoch() * 1000)`, params: [leaseKey] },
      ...statements,
      { sql: 'DELETE FROM settings WHERE key = ?', params: [leaseKey] },
    ]);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: settings\.key/i.test(error.message)) throw busy();
    throw error;
  }
}
