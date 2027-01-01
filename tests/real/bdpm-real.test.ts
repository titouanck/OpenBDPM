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

  async function list(path: string) {
    const res = await app.request('/v1/' + path, {}, env);
    expect(res.status, path).toBe(200);
    return await res.json() as {
      data: Array<{
        cis: string; denomination: string; presentations: {cis: string}[];
        avisHas: {cis: string}[]; asmr: {valeur: string}[];
      }>;
      meta: {pagination: {total: number; totalPages: number}};
    };
  }

  it('returns the same exact results for spaced, compact and equivalent doses', async () => {
    const expected = await list('medicaments?search=doliprane+1+g&limit=100');
    expect(expected.data.length).toBeGreaterThan(0);
    expect(expected.meta.pagination.total).toBe(expected.data.length);
    for (const dose of ['1g', '1000mg', '1+000+mg']) {
      const result = await list('medicaments?search=doliprane+' + dose + '&limit=100');
      expect(result.data).toEqual(expected.data);
    }
    const second = await list('medicaments?search=doliprane+1g&limit=1&page=2');
    expect(second.data).toEqual(expected.data.slice(1, 2));
    expect(second.meta.pagination.total).toBe(expected.data.length);
    expect((await list('medicaments?search=abilify+1mg/ml')).data.length).toBeGreaterThan(0);
    expect((await list('medicaments?search=abilify+1mg')).data.some(m => /mg\/ml/i.test(m.denomination))).toBe(false);
    expect((await list('medicaments?search=abstral+100µg')).data.some(m => m.denomination.includes('100 microgrammes'))).toBe(true);
  });

  it('matches whole numbers without accidentally expanding a strength', async () => {
    const rows = (await list('medicaments?search=doliprane+100')).data;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.denomination.includes('100 mg'))).toBe(true);
    expect((await list('medicaments?search=doliprane+50')).data.some(row => row.denomination.includes('500 mg'))).toBe(false);
  });

  it('keeps identifiers and numeric terms when correcting spelling', async () => {
    expect((await list('medicaments?search=doliparne&cis=99999999')).data).toEqual([]);
    expect((await list('medicaments?search=doliparne&cis=60234100')).data.map(m => m.cis)).toEqual(['60234100']);
    expect((await list('medicaments?search=doliparne+99999999')).data).toEqual([]);
  });

  it('filters HAS levels by exact value and counts the rows returned by substance pages', async () => {
    const asmr = await list('avis-has?asmr=I&limit=100');
    expect(asmr.data.length).toBeGreaterThan(0);
    expect(asmr.data.every(row => row.asmr.some(a => a.valeur === 'I'))).toBe(true);
    const subs = await list('substances?limit=100');
    const { total, totalPages } = subs.meta.pagination;
    const last = await list('substances?limit=100&page=' + totalPages);
    expect(last.data).toHaveLength(total - (totalPages - 1) * 100);
    expect((await list('substances?limit=100&page=' + (totalPages + 1))).data).toEqual([]);
  });

  it('loads all relations for 100 medicines with a bounded query count', async () => {
    const original = env.DB.prepare.bind(env.DB);
    let count = 0;
    env.DB.prepare = (sql) => { count++; return original(sql); };
    try {
      const page = await list('medicaments?limit=100&fields=cis&include=avisHas,presentations,generiques,disponibilites,informationsImportantes');
      expect(page.data).toHaveLength(100);
      expect(count).toBeLessThanOrEqual(8);
      for (const row of page.data) {
        expect(Object.keys(row).sort()).toEqual(['avisHas', 'cis', 'disponibilites', 'generiques', 'informationsImportantes', 'presentations']);
        expect([...row.presentations, ...row.avisHas].every(item => item.cis === row.cis)).toBe(true);
      }
    } finally {
      env.DB.prepare = original;
    }
  });

  it('serves all 3 verified exports (json, csv zip, sqlite)', async () => {
    for (const fmt of ['json', 'csv', 'sqlite'] as const) {
      const res = await app.request(`/v1/export?format=${fmt}`, {}, env);
      expect(res.status).toBe(200);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(100_000);
    }
  });

  it('serves catalog endpoints with 0 D1 data queries and exact counts on real BDPM data', async () => {
    const original = env.DB.prepare.bind(env.DB);
    const sqls: string[] = [];
    env.DB.prepare = (sql) => { sqls.push(sql); return original(sql); };
    try {
      for (const path of ['substances?limit=100', 'generiques?limit=100', 'disponibilites?limit=100', 'ruptures?limit=100']) {
        sqls.length = 0;
        const page = await list(path);
        const dataSqls = sqls.filter((s) => !s.includes('FROM active_pointer'));
        expect(dataSqls, path).toEqual([]);
        expect(page.meta.pagination.total).toBeGreaterThan(0);
      }
      const subs = await list('substances?limit=100');
      expect(subs.meta.pagination.total).toBe(4628);
      const gens = await list('generiques?limit=100');
      expect(gens.meta.pagination.total).toBe(1700);
      const dispos = await list('disponibilites?limit=100');
      expect(dispos.meta.pagination.total).toBe(712);
    } finally {
      env.DB.prepare = original;
    }
  });

  it('exposes accurate BDPM quality report on /v1/qualite', async () => {
    const res = await app.request('/v1/qualite', {}, env);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      data: {
        resume: { nbFichiersSources: number; doublonsDedupliques: number; lignesVides: number; lignesRejetees: number };
        anomalies: Array<{ code: string }>;
      };
    };
    expect(body.data.resume.nbFichiersSources).toBe(11);
    expect(body.data.resume.doublonsDedupliques).toBe(21);
    expect(body.data.resume.lignesVides).toBe(9);
    expect(body.data.resume.lignesRejetees).toBe(0);
    const codes = new Set(body.data.anomalies.map((a) => a.code));
    expect(codes.has('ORPHAN_CIS')).toBe(true);
    expect(codes.has('ORPHAN_HAS_DOSSIERS')).toBe(true);
  });
});
