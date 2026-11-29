import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { checkClaimAfterEdit } from '../../../packages/core/test/claim-race';
import { loadNodeConfig } from '../src/config';
import { createNodeRuntime, type NodeRuntimeHandle } from '../src/create-node-app';
import { compareSemver, createGitHubReleaseChecker } from '../src/update-checker';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D1_DIR = path.resolve(__dirname, '../../../migrations/d1');
const SQLITE_DIR = path.resolve(__dirname, '../../../migrations/sqlite');

const tempDirs: string[] = [];
const handles: NodeRuntimeHandle[] = [];

afterEach(async () => {
  while (handles.length) {
    await handles.pop()!.shutdown();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tickbell-v2-node-'));
  tempDirs.push(dir);
  return dir;
}

describe('TickBell 2.0 Node/Docker runtime & migration parity', () => {
  it('discards a stale due snapshot on SQLite without consuming the delivery receipt', async () => {
    const sent: string[] = [];
    const runtime = createNodeRuntime({
      config: loadNodeConfig({ DB_PATH: ':memory:', NODE_ENV: 'test' }),
      http: {
        request: async () => { throw new Error('Unexpected request'); },
        post: async ({ body }) => {
          sent.push(JSON.parse(body).reminder.title);
          return { ok: true, status: 200, text: '{}' };
        },
      },
    });
    handles.push(runtime);
    await checkClaimAfterEdit(runtime.bundle, runtime.db, sent);
  });

  it('stops retrying when the receiver accepted the entire body but closed without a response', async () => {
    let received = 0;
    const receiver = createServer((req) => { req.on('end', () => { received++; req.socket.destroy(); }); req.resume(); });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    const runtime = createNodeRuntime({ config: loadNodeConfig({ DB_PATH: ':memory:', NODE_ENV: 'test' }) });
    handles.push(runtime);
    const now = Date.UTC(2026, 8, 21, 12);
    try {
      const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/receive`;
      const ch = await runtime.bundle.channels.create({ name: 'receiver', type: 'webhook', enabled: true, config: { url } });
      await runtime.bundle.reminders.create({ title: 'disconnect', scheduledLocal: '2026-09-21T12:00', timezone: 'UTC', channelIds: [ch.id] });
      await runtime.bundle.scheduler.runTick(now);
      await runtime.bundle.scheduler.runTick(now + 60_000);
      expect(received).toBe(1);
      expect(await runtime.db.first({ sql: 'SELECT status, attempts, error FROM deliveries' })).toMatchObject({ status: 'failed', attempts: 1, error: expect.stringContaining('发送状态未知') });
    } finally { await new Promise<void>((r) => receiver.close(() => r())); }
  });

  it('cancels queued retries on individual and batch deletion, including a concurrent send failure', async () => {
    const sent: string[] = [];
    const now = Date.UTC(2026, 8, 21, 12);
    const runtime: NodeRuntimeHandle = createNodeRuntime({
      config: loadNodeConfig({ DB_PATH: ':memory:', NODE_ENV: 'test' }),
      http: { request: async () => { throw new Error('unexpected'); }, post: async ({ body }) => {
        const r = JSON.parse(body).reminder;
        sent.push(r.title);
        if (r.title === 'inflight') await runtime.bundle.reminders.softDelete(r.id);
        return { ok: false, status: 429, text: '{}' };
      } },
    });
    handles.push(runtime);
    const b = runtime.bundle;
    const ch = await b.channels.create({ name: 'test', type: 'webhook', enabled: true, config: { url: 'https://api.day.app/audit' } });
    const make = (title: string) => b.reminders.create({ title, scheduledLocal: '2026-09-21T12:00', timezone: 'UTC', channelIds: [ch.id] });
    const single = await make('single'), batch = await make('batch');
    await make('inflight'); await make('keep');
    await b.scheduler.runTick(now);
    await b.reminders.softDelete(single.id);
    await b.reminders.batch({ action: 'delete', ids: [batch.id] });
    const cut = sent.length;
    await b.scheduler.runTick(now + 60_000);
    expect(sent.slice(cut)).toEqual(['keep']);
    expect(await runtime.db.first({ sql: "SELECT count(*) n FROM deliveries WHERE status='skipped' AND next_retry_at IS NULL" })).toEqual({ n: 3 });
  });

  it('schedules the first JSON backup for today when the configured wall time has not passed', async () => {
    const runtime = createNodeRuntime({ config: loadNodeConfig({ DB_PATH: ':memory:', BACKUP_DIR: makeTempDir(), NODE_ENV: 'test' }) });
    handles.push(runtime);
    const cfg = { enabled: true, time: '03:00', intervalEvery: 1, intervalUnit: 'day', maxFiles: 2 };
    const configure = async (hour: number) => (await runtime.bundle.backup.updateAutoBackupConfig(cfg, Date.UTC(2026, 10, 29, hour))).state.nextRunAt;
    expect(await configure(1)).toBe('2026-11-29T03:00:00.000Z');
    expect(await configure(3)).toBe('2026-11-29T03:00:00.000Z');
    expect(await configure(4)).toBe('2026-11-30T03:00:00.000Z');
  });

  it('produces identical tables and indexes between migrations/d1 and migrations/sqlite', () => {
    const d1Db = new Database(':memory:');
    d1Db.pragma('foreign_keys = ON');
    for (const file of fs.readdirSync(D1_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      d1Db.exec(fs.readFileSync(path.join(D1_DIR, file), 'utf8'));
    }

    const sqliteDb = new Database(':memory:');
    sqliteDb.pragma('foreign_keys = OFF');
    for (const file of fs.readdirSync(SQLITE_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      sqliteDb.exec(fs.readFileSync(path.join(SQLITE_DIR, file), 'utf8'));
    }
    sqliteDb.pragma('foreign_keys = ON');

    const inspectTables = (db: Database.Database) =>
      (
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

    const inspectIndexes = (db: Database.Database) =>
      (
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

    const inspectColumns = (db: Database.Database, table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number }>).map(
        (c) => `${c.name}:${c.type}:${c.notnull}`,
      );

    expect(inspectTables(d1Db)).toEqual(inspectTables(sqliteDb));
    expect(inspectIndexes(d1Db)).toEqual(inspectIndexes(sqliteDb));
    for (const table of inspectTables(d1Db)) {
      expect(inspectColumns(d1Db, table)).toEqual(inspectColumns(sqliteDb, table));
    }

    d1Db.close();
    sqliteDb.close();
  });

  it('supports PBKDF2 Web UI setup, Node capabilities, proxies, local auto-backup, and SQLite VACUUM INTO', async () => {
    const tmpDir = makeTempDir();
    const dbPath = path.join(tmpDir, 'tickbell.db');
    const backupDir = path.join(tmpDir, 'backups');

    const config = loadNodeConfig(
      {
        NODE_ENV: 'test',
        DB_PATH: dbPath,
        BACKUP_DIR: backupDir,
        SCHEDULER_ENABLED: 'false',
        COOKIE_SECURE: 'false',
        ALLOW_PRIVATE_URLS: 'true',
      },
      tmpDir,
    );

    const runtime = createNodeRuntime({
      config,
      http: {
        request: async () => ({ ok: true, status: 204, text: '' }),
        post: async () => ({ ok: true, status: 200, text: '{"code":200}' }),
      },
    });
    handles.push(runtime);

    const app = runtime.bundle.app;
    const req = (p: string, init?: RequestInit) => app.request(`http://localhost:3000${p}`, init);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json = async (res: Response): Promise<any> => res.json();

    // First-run setup stores PBKDF2-SHA256 password hash & session cookie
    const setupRes = await req('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: 'node-admin-password',
        secret: '0123456789abcdef0123456789abcdef',
        globalTimezone: 'Asia/Shanghai',
      }),
    });
    expect(setupRes.status).toBe(200);
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const storedHashRow = await runtime.db.first<{ value: string }>({
      sql: `SELECT value FROM settings WHERE key = 'auth_password_hash'`,
    });
    expect(storedHashRow?.value.startsWith('pbkdf2-sha256$')).toBe(true);

    const headers = { 'Content-Type': 'application/json', Cookie: cookie };

    // Verify Node capabilities
    const statusRes = await json(await req('/api/system/status', { headers }));
    expect(statusRes.data.runtime).toBe('node');
    expect(statusRes.data.capabilities.proxies).toBe(true);
    expect(statusRes.data.capabilities.diskAutoBackup).toBe(true);
    expect(statusRes.data.capabilities.sqliteVacuumBackup).toBe(true);

    // Proxies CRUD + test
    const proxyRes = await req('/api/proxies', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: '本地代理',
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 7890,
        enabled: true,
      }),
    });
    expect(proxyRes.status).toBe(201);
    const proxyId = (await json(proxyRes)).data.id as string;

    const proxyTest = await json(await req(`/api/proxies/${proxyId}/test`, { method: 'POST', headers }));
    expect(proxyTest.data.ok).toBe(true);

    // Disk auto-backup run + list + read + SQLite VACUUM INTO
    const autoRun = await req('/api/backup/auto/run', { method: 'POST', headers });
    expect(autoRun.status).toBe(200);
    const autoFileName = (await json(autoRun)).data.file.name as string;
    expect(autoFileName).toMatch(/^tickbell-auto-\d{8}-\d{6}\.json$/);

    const readBack = await req(`/api/backup/auto/files/${autoFileName}`, { headers });
    expect(readBack.status).toBe(200);

    const sqliteBackupFile = await runtime.runSqliteBackup();
    expect(sqliteBackupFile).toMatch(/^tickbell-\d{8}-\d{6}\.db$/);
    expect(fs.existsSync(path.join(backupDir, sqliteBackupFile!))).toBe(true);
  });

  it('ignores spoofed CF-Connecting-IP and X-Forwarded-Proto headers when TRUST_PROXY is false', async () => {
    const dir = makeTempDir();
    const config = loadNodeConfig(
      {
        NODE_ENV: 'test',
        DB_PATH: path.join(dir, 'trust.db'),
        ADMIN_PASSWORD: 'direct-node-password',
        TRUST_PROXY: 'false',
        SCHEDULER_ENABLED: 'false',
      },
      dir,
    );
    const runtime = createNodeRuntime({ config });
    handles.push(runtime);

    // 1. Spoofing X-Forwarded-Proto: https over HTTP must NOT mark session cookie Secure
    const okLogin = await runtime.bundle.app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ password: 'direct-node-password' }),
    });
    expect(okLogin.status).toBe(200);
    expect(okLogin.headers.get('set-cookie') ?? '').not.toContain('Secure');

    // 2. Spoofing CF-Connecting-IP or X-Forwarded-For must NOT bypass 5/min rate limit (1 already used above)
    for (let i = 0; i < 4; i += 1) {
      const res = await runtime.bundle.app.request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': `10.0.0.${i + 1}`,
          'X-Forwarded-For': `10.0.1.${i + 1}`,
        },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      expect(res.status).toBe(401);
    }
    const blocked = await runtime.bundle.app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '10.0.0.99',
      },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    expect(blocked.status).toBe(429);
  });

  it('compares semver correctly and caches GitHub Release update checks', async () => {
    expect(compareSemver('v2.1.0', '2.0.0')).toBeGreaterThan(0);
    expect(compareSemver('2.0.0', 'v2.0.0')).toBe(0);
    expect(compareSemver('1.9.9', '2.0.0')).toBeLessThan(0);
    expect(compareSemver('2.1.0', '2.1.0-beta.1')).toBeGreaterThan(0);

    let fetchCalls = 0;
    const checker = createGitHubReleaseChecker({
      enabled: true,
      currentVersion: '2.0.0',
      releaseApiUrl: 'https://api.github.com/repos/WishMelz/tickbell/releases/latest',
      cacheTtlMs: 60_000,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            tag_name: 'v2.1.0',
            html_url: 'https://github.com/WishMelz/tickbell/releases/tag/v2.1.0',
            body: '- 新增版本更新提醒',
            published_at: '2026-11-27T00:00:00Z',
            draft: false,
            prerelease: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    const r1 = await checker(false);
    expect(r1.supported).toBe(true);
    expect(r1.hasUpdate).toBe(true);
    expect(r1.latestVersion).toBe('2.1.0');
    expect(r1.releaseUrl).toBe('https://github.com/WishMelz/tickbell/releases/tag/v2.1.0');
    expect(fetchCalls).toBe(1);

    // Cached hit should not re-fetch
    const r2 = await checker(false);
    expect(r2.latestVersion).toBe('2.1.0');
    expect(fetchCalls).toBe(1);

    // Force refresh bypasses cache
    const r3 = await checker(true);
    expect(r3.latestVersion).toBe('2.1.0');
    expect(fetchCalls).toBe(2);
  });
});
