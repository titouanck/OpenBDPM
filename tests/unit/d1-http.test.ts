import { describe, expect, it } from 'vitest';
import { CloudflareD1HttpDb, groupD1Statements } from '../../src/sync/d1-client.js';

describe('CloudflareD1HttpDb batching', () => {
  it('merges consecutive INSERT statements up to 95 bound params', () => {
    const stmts = Array.from({ length: 10 }, (_, i) => ({
      sql: 'INSERT OR IGNORE INTO demo (a, b, c) VALUES (?, ?, ?)',
      params: [`a${i}`, `b${i}`, i],
    }));
    const grouped = groupD1Statements(stmts);
    expect(grouped.length).toBe(1);
    expect(grouped[0]?.params?.length).toBe(30);
    expect(grouped[0]?.sql).toContain('VALUES (?, ?, ?), (?, ?, ?)');

    // 40 lignes x 3 params = 120 params -> découpé en 2 requêtes (31*3=93 et 9*3=27)
    const many = Array.from({ length: 40 }, (_, i) => ({
      sql: 'INSERT OR IGNORE INTO demo (a, b, c) VALUES (?, ?, ?)',
      params: [`a${i}`, `b${i}`, i],
    }));
    const split = groupD1Statements(many);
    expect(split.length).toBe(2);
    expect(split[0]?.params?.length).toBeLessThanOrEqual(95);
    expect(split[1]?.params?.length).toBeLessThanOrEqual(95);
  });

  it('always sends JSON object { sql, params } and accumulates D1 meta metrics', async () => {
    const bodies: unknown[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ success: true, results: [], meta: { changes: 2, rows_written: 4, rows_read: 1 } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const db = new CloudflareD1HttpDb({
      accountId: 'acc',
      databaseId: 'db',
      apiToken: 'tok',
      fetchImpl: mockFetch,
    });
    await db.batch([
      { sql: 'INSERT OR IGNORE INTO demo (a, b) VALUES (?, ?)', params: ['x', 1] },
      { sql: 'INSERT OR IGNORE INTO demo (a, b) VALUES (?, ?)', params: ['y', 2] },
    ]);

    expect(bodies.length).toBe(1);
    expect(Array.isArray(bodies[0])).toBe(false);
    expect((bodies[0] as { sql: string; params: unknown[] }).params).toEqual(['x', 1, 'y', 2]);
    expect(db.getMetrics()).toEqual({ rowsWritten: 4, rowsRead: 1 });
  });
});
