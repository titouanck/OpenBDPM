import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAllBdpmFiles } from '../../src/shared/bdpm-parsers.js';
import { BDPM_SOURCES } from '../../src/shared/constants.js';
import { runSync } from '../../src/sync/engine.js';
import { validateDataset } from '../../src/sync/validation.js';
import app from '../../src/worker/index.js';
import { createTestDb, makeWorkerEnv, MemoryStorage } from '../unit/d1-shim.js';

const RAW_DIR = join(process.cwd(), '.bdpm-data/raw');

describe('Real BDPM dataset verification (11 files)', () => {
  let tmpDir: string;
  let sqlitePath: string;
  let storage: MemoryStorage;
  let env: Env;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openbdpm-real-'));
    sqlitePath = join(tmpDir, 'real.sqlite');
    storage = new MemoryStorage();
    const db = createTestDb(sqlitePath);
    const result = await runSync({
      mode: 'replay',
      db,
      storage,
      localRawDir: RAW_DIR,
      dailyWriteBudget: 2_000_000,
      dailyReadBudget: 20_000_000,
      maxRunDurationMs: 120_000,
      batchSize: 500,
    });
    console.log('REAL SYNC RESULT:', JSON.stringify({
      status: result.status,
      rev: result.rev,
      rowsWritten: result.rowsWritten,
      rowsRead: result.rowsRead,
      anomalies: result.anomalies.length,
      exports: result.exports?.verification,
    }));
    expect(result.status).toBe('completed');
    db.close();
    env = makeWorkerEnv(sqlitePath, storage);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses and validates all 11 official files with zero blocking anomalies', () => {
    const files = {} as Record<typeof BDPM_SOURCES[number]['id'], Uint8Array>;
    for (const spec of BDPM_SOURCES) {
      const buf = readFileSync(join(RAW_DIR, spec.filename));
      files[spec.id] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const parsed = parseAllBdpmFiles(files);
    const validation = validateDataset(parsed, null);
    expect(validation.ok).toBe(true);
    expect(parsed.specialites.parsedRows).toBe(15884);
    expect(parsed.presentations.parsedRows).toBe(20927);
    expect(parsed.disponibilites.duplicateLines).toBe(21);
    expect(parsed.cpd.emptyLines).toBe(9);
  });

  it('verifies Doliprane, multi-active, multi-HAS, and dispo without CIP', async () => {
    // 1. Parcours 2 requêtes Doliprane
    const s = await (await app.request('/v1/medicaments?search=doliprane', {}, env)).json() as { data: Array<{ cis: string }> };
    expect(s.data.map((d) => d.cis)).toContain('60234100');

    const doli = await (await app.request('/v1/medicaments/60234100', {}, env)).json() as { data: { denomination: string; compositions: unknown[] } };
    expect(doli.data.denomination).toContain('DOLIPRANE 1000 mg');
    expect(doli.data.compositions.length).toBeGreaterThanOrEqual(1);

    // 2. Fiche multi-active (60004932)
    const multi = await (await app.request('/v1/medicaments/60004932', {}, env)).json() as { data: { substancesActives: string[] } };
    expect(multi.data.substancesActives.length).toBeGreaterThanOrEqual(2);

    // 3. Fiche à multiples avis HAS (62689214)
    const has = await (await app.request('/v1/medicaments/62689214', {}, env)).json() as { data: { avisHas: Array<{ smr: unknown[] }> } };
    const totalSmr = has.data.avisHas.reduce((acc, d) => acc + d.smr.length, 0);
    expect(totalSmr).toBeGreaterThanOrEqual(10);

    // 4. Signalement sans CIP (62497388)
    const dispo = await (await app.request('/v1/disponibilites?cis=62497388', {}, env)).json() as { data: Array<{ cip13: string | null; portee: string }> };
    expect(dispo.data.length).toBeGreaterThanOrEqual(1);
    expect(dispo.data[0]?.cip13).toBeNull();
    expect(dispo.data[0]?.portee).toBe('cis');
  });

  it('serves all 3 verified exports (json, csv zip, sqlite)', async () => {
    for (const fmt of ['json', 'csv', 'sqlite'] as const) {
      const res = await app.request(`/v1/export?format=${fmt}`, {}, env);
      expect(res.status).toBe(200);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(100_000);
    }
  });
});
