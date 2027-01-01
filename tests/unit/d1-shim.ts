import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { LocalSqliteDb } from '../../src/sync/d1-client.js';
import type { ObjectStorage } from '../../src/sync/storage.js';

export function createTestDb(sqlitePath: string = ':memory:'): LocalSqliteDb {
  const db = new LocalSqliteDb(sqlitePath);
  const migrationsDir = join(process.cwd(), 'migrations');
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const schema = readFileSync(join(migrationsDir, file), 'utf-8');
    db.execRaw(schema);
  }
  return db;
}

/** Adaptateur D1Database minimal pour tester le Worker Hono avec `node:sqlite`. */
export function wrapSqliteAsD1(sqlitePath: string): D1Database {
  const raw = new DatabaseSync(sqlitePath);

  const makeStmt = (sql: string, params: SQLInputValue[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values as SQLInputValue[]);
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const stmt = raw.prepare(sql);
      const row = stmt.get(...params) as T | undefined;
      return row ?? null;
    },
    async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: Record<string, unknown> }> {
      const stmt = raw.prepare(sql);
      const results = stmt.all(...params) as unknown as T[];
      return { results, success: true, meta: {} };
    },
    async run() {
      const stmt = raw.prepare(sql);
      const info = stmt.run(...params);
      return { success: true, results: [], meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]) {
      const results = [];
      for (const stmt of statements) {
        results.push(await stmt.all<T>());
      }
      return results;
    },
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

export class MemoryStorage implements ObjectStorage {
  readonly map = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    this.map.set(key, { bytes: new Uint8Array(body), contentType });
  }

  async putFile(key: string, filePath: string, contentType: string): Promise<void> {
    const buf = await readFile(filePath);
    this.map.set(key, { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), contentType });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const entry = this.map.get(key);
    return entry ? new Uint8Array(entry.bytes) : null;
  }

  async exists(key: string): Promise<boolean> {
    return this.map.has(key);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  asR2Bucket(): R2Bucket {
    const map = this.map;
    return {
      async get(key: string) {
        const entry = map.get(key);
        if (!entry) return null;
        return {
          key,
          size: entry.bytes.byteLength,
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(entry.bytes);
              controller.close();
            },
          }),
          async arrayBuffer() {
            return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength);
          },
          async text() {
            return new TextDecoder().decode(entry.bytes);
          },
        };
      },
    } as unknown as R2Bucket;
  }
}

export function makeWorkerEnv(sqlitePath: string, storage: MemoryStorage, overrides: Partial<Env> = {}): Env {
  return {
    DB: wrapSqliteAsD1(sqlitePath),
    STORAGE: storage.asR2Bucket(),
    ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } as unknown as Fetcher,
    PUBLIC_API_URL: 'http://localhost:8787',
    RATE_LIMIT_PER_MIN: '90',
    SEARCH_RATE_LIMIT_PER_MIN: '60',
    DETAIL_RATE_LIMIT_PER_MIN: '300',
    EXPORT_RATE_LIMIT_PER_MIN: '10',
    SEARCH_DAILY_LIMIT_PER_IP: '2000',
    LIST_DAILY_LIMIT_PER_IP: '3000',
    DETAIL_DAILY_LIMIT_PER_IP: '10000',
    EXPORT_DAILY_LIMIT_PER_IP: '30',
    CACHE_TTL_SECONDS: '0',
    EDGE_CACHE_TTL_SECONDS: '0',
    ...overrides,
  } as unknown as Env;
}
