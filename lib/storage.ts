import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Where the dashboard keeps its data: form submissions, text edits and
 * rate-limit counters.
 *
 * Two drivers, picked from the environment:
 *
 *  - Cloudflare D1 (production on Vercel) — when CLOUDFLARE_ACCOUNT_ID,
 *    CLOUDFLARE_D1_DATABASE_ID and CLOUDFLARE_API_TOKEN are all set. Queries go
 *    over Cloudflare's REST API, so any host can use it; serverless hosts like
 *    Vercel have no persistent disk.
 *  - Local JSON files under DATA_DIR (default `.data/`) — development, or a
 *    host with a persistent volume.
 *
 * Records are stored one per row (collection + id), so two submissions
 * arriving at once on different serverless instances can't overwrite each
 * other.
 */

export type StoredRecord = { id: string; createdAt: string };

export interface Storage {
  readonly kind: 'cloudflare-d1' | 'files';
  /** All records of a collection, newest first. */
  list<T extends StoredRecord>(collection: string): Promise<T[]>;
  get<T extends StoredRecord>(collection: string, id: string): Promise<T | null>;
  /** Insert or replace one record. */
  put(collection: string, record: StoredRecord): Promise<void>;
  /** Delete records by id; returns how many existed. */
  remove(collection: string, ids: string[]): Promise<number>;
  /** Single JSON documents (e.g. the text overrides). */
  getDoc<T>(key: string): Promise<T | null>;
  putDoc(key: string, value: unknown): Promise<void>;
  /** Fixed-window counter: count this hit and return the window's total and reset time (ms). */
  hit(key: string, windowMs: number): Promise<{ count: number; reset: number }>;
}

// ---------------------------------------------------------------------------
// Cloudflare D1 over the REST API
// ---------------------------------------------------------------------------

type D1Response = {
  success: boolean;
  errors?: Array<{ message: string }>;
  result?: Array<{ results?: Array<Record<string, unknown>>; success: boolean }>;
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS records (
     collection TEXT NOT NULL,
     id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     body TEXT NOT NULL,
     PRIMARY KEY (collection, id)
   )`,
  'CREATE INDEX IF NOT EXISTS records_by_date ON records (collection, created_at DESC)',
  'CREATE TABLE IF NOT EXISTS docs (key TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset INTEGER NOT NULL)',
];

class D1Storage implements Storage {
  readonly kind = 'cloudflare-d1' as const;
  private ready: Promise<void> | null = null;

  constructor(
    private accountId: string,
    private databaseId: string,
    private token: string,
    // Overridable only so the driver can be tested against a local stand-in.
    private apiBase = process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4',
  ) {}

  private async raw(sql: string, params: unknown[] = []) {
    const res = await fetch(`${this.apiBase}/accounts/${this.accountId}/d1/database/${this.databaseId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
      // No `cache: 'no-store'`: on a prerendered page that would force the
      // route dynamic. POST fetches aren't cached by Next.js anyway.
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => null)) as D1Response | null;
    if (!res.ok || !json?.success) {
      const reason = json?.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
      throw new Error(`[storage] D1 query failed: ${reason}`);
    }
    return json.result?.[0]?.results ?? [];
  }

  /** Create the tables once per server instance, before the first query. */
  private async query(sql: string, params: unknown[] = []) {
    this.ready ??= (async () => {
      for (const stmt of SCHEMA) await this.raw(stmt);
    })().catch((err) => {
      this.ready = null;
      throw err;
    });
    await this.ready;
    return this.raw(sql, params);
  }

  async list<T extends StoredRecord>(collection: string) {
    const rows = await this.query('SELECT body FROM records WHERE collection = ?1 ORDER BY created_at DESC', [collection]);
    return rows.map((r) => JSON.parse(String(r.body)) as T);
  }

  async get<T extends StoredRecord>(collection: string, id: string) {
    const rows = await this.query('SELECT body FROM records WHERE collection = ?1 AND id = ?2', [collection, id]);
    return rows[0] ? (JSON.parse(String(rows[0].body)) as T) : null;
  }

  async put(collection: string, record: StoredRecord) {
    await this.query(
      `INSERT INTO records (collection, id, created_at, body) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (collection, id) DO UPDATE SET body = excluded.body`,
      [collection, record.id, record.createdAt, JSON.stringify(record)],
    );
  }

  async remove(collection: string, ids: string[]) {
    let removed = 0;
    // D1 caps bound parameters per query; delete in chunks.
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const marks = chunk.map((_, j) => `?${j + 2}`).join(', ');
      const rows = await this.query(`DELETE FROM records WHERE collection = ?1 AND id IN (${marks}) RETURNING id`, [collection, ...chunk]);
      removed += rows.length;
    }
    return removed;
  }

  async getDoc<T>(key: string) {
    const rows = await this.query('SELECT body FROM docs WHERE key = ?1', [key]);
    return rows[0] ? (JSON.parse(String(rows[0].body)) as T) : null;
  }

  async putDoc(key: string, value: unknown) {
    await this.query(
      `INSERT INTO docs (key, body, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
      [key, JSON.stringify(value), new Date().toISOString()],
    );
  }

  async hit(key: string, windowMs: number) {
    const now = Date.now();
    const rows = await this.query(
      `INSERT INTO rate_limits (key, count, reset) VALUES (?1, 1, ?2)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset <= ?3 THEN 1 ELSE rate_limits.count + 1 END,
         reset = CASE WHEN rate_limits.reset <= ?3 THEN ?2 ELSE rate_limits.reset END
       RETURNING count, reset`,
      [key, now + windowMs, now],
    );
    // Occasionally sweep expired counters so the table stays small.
    if (Math.random() < 0.02) this.query('DELETE FROM rate_limits WHERE reset <= ?1', [now]).catch(() => undefined);
    return { count: Number(rows[0]?.count ?? 1), reset: Number(rows[0]?.reset ?? now + windowMs) };
  }
}

// ---------------------------------------------------------------------------
// Local JSON files
// ---------------------------------------------------------------------------

class FileStorage implements Storage {
  readonly kind = 'files' as const;
  private queue: Promise<unknown> = Promise.resolve();
  private buckets = new Map<string, { count: number; reset: number }>();

  private dir = () => path.resolve(process.env.DATA_DIR || '.data');

  private async read<T>(file: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.dir(), file), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
      throw err;
    }
  }

  /** Write-to-temp + rename, serialised, so a crash never leaves half a file. */
  private write(file: string, value: unknown) {
    const run = this.queue.then(async () => {
      await fs.mkdir(this.dir(), { recursive: true });
      const target = path.join(this.dir(), file);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
      await fs.rename(tmp, target);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Read-modify-write of one collection file, serialised against other writes. */
  private mutate<R>(collection: string, fn: (rows: StoredRecord[]) => R): Promise<R> {
    const run = this.queue.then(async () => {
      const rows = await this.read<StoredRecord[]>(`${collection}.json`, []);
      const result = fn(rows);
      await fs.mkdir(this.dir(), { recursive: true });
      const target = path.join(this.dir(), `${collection}.json`);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(rows, null, 2), 'utf8');
      await fs.rename(tmp, target);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async list<T extends StoredRecord>(collection: string) {
    const rows = await this.read<T[]>(`${collection}.json`, []);
    return [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get<T extends StoredRecord>(collection: string, id: string) {
    return (await this.list<T>(collection)).find((r) => r.id === id) ?? null;
  }

  async put(collection: string, record: StoredRecord) {
    await this.mutate(collection, (rows) => {
      const i = rows.findIndex((r) => r.id === record.id);
      if (i === -1) rows.unshift(record);
      else rows[i] = record;
    });
  }

  async remove(collection: string, ids: string[]) {
    const wanted = new Set(ids);
    return this.mutate(collection, (rows) => {
      const kept = rows.filter((r) => !wanted.has(r.id));
      const removed = rows.length - kept.length;
      rows.splice(0, rows.length, ...kept);
      return removed;
    });
  }

  async getDoc<T>(key: string) {
    return this.read<T | null>(`${key}.json`, null);
  }

  async putDoc(key: string, value: unknown) {
    await this.write(`${key}.json`, value);
  }

  /** In memory: per server process, reset on restart — fine for one Node server. */
  async hit(key: string, windowMs: number) {
    const now = Date.now();
    if (this.buckets.size > 5000) for (const [k, b] of this.buckets) if (b.reset <= now) this.buckets.delete(k);
    const b = this.buckets.get(key);
    if (!b || b.reset <= now) {
      const fresh = { count: 1, reset: now + windowMs };
      this.buckets.set(key, fresh);
      return fresh;
    }
    b.count++;
    return { ...b };
  }
}

// ---------------------------------------------------------------------------

let instance: Storage | null = null;

export function storage(): Storage {
  if (instance) return instance;
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_D1_DATABASE_ID: db, CLOUDFLARE_API_TOKEN: token } = process.env;
  instance = account && db && token ? new D1Storage(account, db, token) : new FileStorage();
  return instance;
}
