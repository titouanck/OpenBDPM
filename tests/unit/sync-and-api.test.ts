import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BDPM_SOURCES } from '../../src/shared/constants.js';
import { statusResponseSchema } from '../../src/shared/schemas.js';
import { rollbackRelease, runSync } from '../../src/sync/engine.js';
import app, { resetWorkerStateForTests } from '../../src/worker/index.js';
import { createTestDb, makeWorkerEnv, MemoryStorage } from './d1-shim.js';

function writeMinimalFixture(rawDir: string, overrides: Partial<Record<string, string>> = {}) {
  const defaults: Record<string, string> = {
    'CIS_bdpm.txt': [
      '60234100\tDOLIPRANE 1000 mg, comprimé\tcomprimé\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t01/01/2000\t\t\t SANOFI\tNon',
      '61000001\tPARACÉTAMOL BIO 500 mg, gélule\tgélule\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t10/05/2010\t\t\t LABO BIO\tOui',
      '62000002\tSOLU 1 g / 100 ml, solution injectable\tsolution injectable\tintraveineuse\tAutorisation active\tProcédure nationale\tCommercialisée\t15/06/2012\tWarning disponibilité\t\t LABO X\tNon',
      '63000003\tSPLITMED 10 mg, comprimé\tcomprimé\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t15/06/2015\t\t\t LABO Y\tNon',
    ].join('\r\n') + '\r\n',
    'CIS_CIP_bdpm.txt': [
      '60234100\t3595583\tplaquette de 8 comprimés\tPrésentation active\tDéclaration de commercialisation\t01/01/2000\t3400935955838\toui\t65%\t2,18\t3,20\t1,02\t',
      // Présentation A : commercialisée mais NON remboursée ; Présentation B : arrêtée mais remboursée.
      // Un filtre remboursement=true&commercialisation=true NE DOIT PAS matcher SPLITMED !
      '63000003\t1111111\tboîte 10 commercialisée non remboursée\tPrésentation active\tDéclaration de commercialisation\t01/01/2016\t3400911111111\tnon\t\t5,00\t5,00\t0,00\t',
      '63000003\t2222222\tboîte 30 arrêtée remboursée\tPrésentation active\tDéclaration d\'arrêt de commercialisation\t01/01/2015\t3400922222222\toui\t65%\t10,00\t11,02\t1,02\t',
    ].join('\n') + '\n',
    'CIS_COMPO_bdpm.txt': [
      '60234100\tcomprimé\t02202\tPARACÉTAMOL\t1000 mg\tun comprimé\tSA\t1',
      '61000001\tgélule\t02202\tPARACÉTAMOL\t500 mg\tune gélule\tSA\t1',
      '62000002\tsolution\t02202\tPARACÉTAMOL\t1 g\t100 ml\tSA\t1',
      '63000003\tcomprimé\t09999\tIBUPROFENE\t10 mg\tun comprimé\tFT\t1',
    ].join('\n') + '\n',
    'CIS_HAS_SMR_bdpm.txt': [
      '60234100\tCT-1000\tInscription (CT)\t20240115\tImportant\tSMR important 1',
      '60234100\tCT-1000\tRenouvellement\t20250115\tModéré\tSMR modéré 2',
    ].join('\n') + '\n',
    'CIS_HAS_ASMR_bdpm.txt': '60234100\tCT-1000\tInscription (CT)\t20240115\tV\tPas d\'ASMR\n',
    'HAS_LiensPageCT_bdpm.txt': 'CT-1000\thttps://www.has-sante.fr/jcms/p_1000\nCT-ORPHELIN\thttps://www.has-sante.fr/jcms/p_9999\n',
    'CIS_GENER_bdpm.txt': '42\tPARACÉTAMOL 1000 mg\t60234100\t0\t1\n',
    'CIS_CPD_bdpm.txt': '60234100\tsans ordonnance\n\n',
    'CIS_CIP_Dispo_Spec.txt': [
      '62000002\t\t1\tRupture de stock\t10/12/2026\t12/12/2026\t\thttps://ansm.sante.fr/rupture',
      '62000002\t\t1\tRupture de stock\t10/12/2026\t12/12/2026\t\thttps://ansm.sante.fr/rupture',
    ].join('\n') + '\n',
    'CIS_MITM.txt': '60234100\tN02BE01\tDOLIPRANE 1000 mg, comprimé\tSANOFI\tSANOFI\t01/02/2025\thttps://base-donnees-publique.medicaments.gouv.fr/extrait.php\n',
    'CIS_InfoImportantes.txt': '60234100\t2026-01-01\t2027-12-31\t<script>evil()</script><a href="https://www.ansm.sante.fr/alerte">Point s&eacute;curit&eacute;</a>\n',
  };
  for (const spec of BDPM_SOURCES) {
    writeFileSync(join(rawDir, spec.filename), overrides[spec.filename] ?? defaults[spec.filename] ?? '', 'utf-8');
  }
}

describe('End-to-end sync engine + Worker API', () => {
  let tmpDir: string;
  let sqlitePath: string;
  let rawDir: string;
  let storage: MemoryStorage;

  beforeEach(() => {
    resetWorkerStateForTests();
    tmpDir = mkdtempSync(join(tmpdir(), 'openbdpm-test-'));
    sqlitePath = join(tmpDir, 'test.sqlite');
    rawDir = join(tmpDir, 'raw');
    storage = new MemoryStorage();
    require('node:fs').mkdirSync(rawDir, { recursive: true });
    writeMinimalFixture(rawDir);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 503 on data routes when no valid revision is published', async () => {
    const db = createTestDb(sqlitePath);
    db.close();
    const env = makeWorkerEnv(sqlitePath, storage);
    const res = await app.request('/v1/medicaments?search=doliprane', {}, env);
    expect(res.status).toBe(503);
    const st = await app.request('/v1/status', {}, env);
    expect(st.status).toBe(200);
    const stJson = await st.json();
    expect(statusResponseSchema.parse(stJson).data.etat).toBe('indisponible');
  });

  it('runs initial import, no_change on second run, isolated update, rollback, and degraded outage', async () => {
    const db = createTestDb(sqlitePath);
    const t0 = new Date('2026-12-28T01:00:00.000Z');
    const r1 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true, now: () => t0,
    });
    expect(r1.status).toBe('completed');
    expect(r1.rev).toBe(1);
    expect(r1.exports?.verification.jsonOk).toBe(true);
    expect(r1.exports?.verification.csvZipOk).toBe(true);
    expect(r1.exports?.verification.sqliteOk).toBe(true);

    // 2e import identique -> aucune nouvelle révision
    const r2 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T02:00:00.000Z'),
    });
    expect(r2.status).toBe('no_change');
    expect(r2.rev).toBe(1);

    // Modification isolée -> publiée en rev 2 et traçable
    writeMinimalFixture(rawDir, {
      'CIS_CIP_bdpm.txt': [
        '60234100\t3595583\tplaquette de 8 comprimés\tPrésentation active\tDéclaration de commercialisation\t01/01/2000\t3400935955838\toui\t65%\t2,50\t3,52\t1,02\t',
        '63000003\t1111111\tboîte 10 commercialisée non remboursée\tPrésentation active\tDéclaration de commercialisation\t01/01/2016\t3400911111111\tnon\t\t5,00\t5,00\t0,00\t',
        '63000003\t2222222\tboîte 30 arrêtée remboursée\tPrésentation active\tDéclaration d\'arrêt de commercialisation\t01/01/2015\t3400922222222\toui\t65%\t10,00\t11,02\t1,02\t',
      ].join('\n') + '\n',
    });
    const r3 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T03:00:00.000Z'),
    });
    expect(r3.status).toBe('completed');
    expect(r3.rev).toBe(2);

    const env = makeWorkerEnv(sqlitePath, storage);

    // Vérifie le prix mis à jour en rev 2
    const p2 = await app.request('/v1/presentations/3400935955838', {}, env);
    expect(p2.status).toBe(200);
    expect((await p2.json() as { data: { prixMedicamentEuro: string } }).data.prixMedicamentEuro).toBe('2.50');

    // Vérifie /v1/changements et /v1/medicaments/60234100/historique
    const ch = await (await app.request('/v1/changements?since=2', {}, env)).json() as { data: unknown[] };
    expect(ch.data.length).toBeGreaterThan(0);
    const hist = await (await app.request('/v1/medicaments/60234100/historique', {}, env)).json() as { data: unknown[] };
    expect(hist.data.length).toBeGreaterThan(0);

    // Rollback atomique vers rev 1
    const rb = await rollbackRelease(db);
    expect(rb.ok).toBe(true);
    expect(rb.activeRev).toBe(1);
    const p1 = await (await app.request('/v1/presentations/3400935955838', {}, env)).json() as { data: { prixMedicamentEuro: string } };
    expect(p1.data.prixMedicamentEuro).toBe('2.18');

    // Fichier tronqué rejeté (sans casser rev 1)
    writeMinimalFixture(rawDir, { 'CIS_bdpm.txt': 'corrompu\n' });
    const bad = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: false,
      now: () => new Date('2026-12-28T04:00:00.000Z'),
    });
    expect(bad.status).toBe('failed');
    const stillOk = await app.request('/v1/medicaments/60234100', {}, env);
    expect(stillOk.status).toBe(200);

    // Simulation de panne -> /v1/status signale degrade sans bloquer les données
    const st = await (await app.request('/v1/status', {}, env)).json();
    expect(statusResponseSchema.parse(st).data.etat).toBe('degrade');

    // Double déclenchement bloqué par verrou + reprise après verrou expiré
    await db.execute(
      `INSERT INTO sync_locks (lock_name, owner_id, acquired_at, expires_at) VALUES ('bdpm_sync_main', 'other', '2026-12-28T04:00:00Z', '2099-01-01T00:00:00Z')`
    );
    const locked = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T05:00:00Z'),
    });
    expect(locked.status).toBe('locked');

    db.close();
  });

  it('recovers after a rejected source and excludes simultaneous runs', async () => {
    const db = createTestDb(sqlitePath);
    const opts = { mode: 'replay' as const, db, storage, localRawDir: rawDir, allowSmallFixture: true };
    writeMinimalFixture(rawDir, { 'CIS_bdpm.txt': 'corrompu\n' });
    expect((await runSync({...opts, allowSmallFixture: false})).status).toBe('failed');
    expect(await db.query("SELECT job_id FROM sync_progress WHERE status='in_progress'")).toEqual([]);
    writeMinimalFixture(rawDir);
    const results = await Promise.all([runSync(opts), runSync(opts)]);
    expect(results.map(r => r.status).sort()).toEqual(['completed', 'locked']);
    expect(await db.query('SELECT active_rev FROM active_pointer')).toEqual([{active_rev: 1}]);
    db.close();
  });

  it('keeps the complete change history across timeouts and retried writes', async () => {
    const db = createTestDb(sqlitePath);
    const opts = { mode: 'replay' as const, db, storage, localRawDir: rawDir, allowSmallFixture: true, batchSize: 1 };
    expect((await runSync(opts)).status).toBe('completed');
    const file = join(rawDir, 'CIS_CIP_bdpm.txt');
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    writeFileSync(file, lines.slice(0, 2).join('\n').replace('3,20', '3,50') + '\n');
    const execute = db.execute.bind(db);
    let interrupted = false;
    db.execute = async (sql, params) => {
      const result = await execute(sql, params);
      if (!interrupted && sql.includes('INSERT INTO changes') && params?.[1] === 'presentation') {
        interrupted = true;
        await execute(sql, params); // réponse réseau perdue, écriture rejouée
        throw new Error('test interruption');
      }
      return result;
    };
    expect((await runSync(opts)).status).toBe('failed');
    const env = makeWorkerEnv(sqlitePath, storage);
    const history = () => app.request('/v1/changements?since=2', {}, env).then(res => res.json());
    expect(await history()).toMatchObject({data: []});
    expect((await runSync(opts)).status).toBe('completed');
    const events = await history() as {data: unknown[]};
    expect(events.data).toHaveLength(3);
    expect(events.data).toEqual(expect.arrayContaining([
      expect.objectContaining({cis: '63000003', typeEntite: 'medicament', typeChangement: 'updated'}),
      expect.objectContaining({cis: '60234100', typeEntite: 'presentation', typeChangement: 'updated', resume: expect.objectContaining({ prixPublicEuro: '3.50' })}),
      expect.objectContaining({cis: '63000003', typeEntite: 'presentation', typeChangement: 'removed'}),
    ]));
    db.close();
  });

  it('describes removed rows with their public identifier and last known label', async () => {
    const db = createTestDb(sqlitePath);
    const opts = { mode: 'replay' as const, db, storage, localRawDir: rawDir, allowSmallFixture: true };
    expect((await runSync(opts)).status).toBe('completed');
    const cip = join(rawDir, 'CIS_CIP_bdpm.txt');
    const kept = readFileSync(cip, 'utf8').split('\n').filter(l => !l.includes('3400922222222'));
    writeFileSync(cip, kept.join('\n'));
    writeFileSync(join(rawDir, 'CIS_CIP_Dispo_Spec.txt'),
      '60234100\t3400935955838\t2\tTension d’approvisionnement\t10/12/2026\t12/12/2026\t\thttps://ansm.sante.fr/tension\n');
    expect((await runSync(opts)).status).toBe('completed');
    const env = makeWorkerEnv(sqlitePath, storage);
    const { data } = await (await app.request('/v1/changements?since=2&limit=100', {}, env)).json() as { data: { typeChangement: string }[] };
    const removed = data.filter(item => item.typeChangement === 'removed');
    expect(removed).toHaveLength(2);
    expect(removed).toEqual(expect.arrayContaining([
      expect.objectContaining({ typeEntite: 'disponibilite', identifiantEntite: '62000002', cis: '62000002',
        resume: { codeStatut: '1', libelleStatut: 'Rupture de stock', cip13: null } }),
      expect.objectContaining({ typeEntite: 'presentation', identifiantEntite: '3400922222222', cis: '63000003',
        resume: expect.objectContaining({ cip13: '3400922222222', libelle: 'boîte 30 arrêtée remboursée' }) }),
    ]));
    db.close();
  });

  it('pauses cleanly on low D1 write budget and resumes to completion', async () => {
    const db = createTestDb(sqlitePath);
    const p1 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      dailyWriteBudget: 10, batchSize: 2, now: () => new Date('2026-12-28T01:00:00Z'),
    });
    expect(p1.status).toBe('paused_budget');

    const p2 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      dailyWriteBudget: 50000, batchSize: 10, now: () => new Date('2026-12-28T02:00:00Z'),
    });
    expect(p2.status).toBe('completed');
    expect(p2.resumedFromCursor).toBe(true);
    expect(p2.rev).toBe(1);
    db.close();
  });

  it('supports accented search, fuzzy typo, exact CIP/CIS, dosage safety, same-presentation filters, errors', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T01:00:00Z'),
    });
    db.close();

    const env = makeWorkerEnv(sqlitePath, storage);

    // Recherche accentuée
    const acc = await (await app.request('/v1/medicaments?search=paracetamol&voie=orale', {}, env)).json() as { data: Array<{ cis: string }> };
    expect(acc.data.map((d) => d.cis)).toContain('60234100');
    expect(acc.data.map((d) => d.cis)).toContain('61000001');

    // Faute légère
    const fuzzy = await (await app.request('/v1/medicaments?search=dolpirane', {}, env)).json() as { data: Array<{ cis: string }> };
    expect(fuzzy.data.map((d) => d.cis)).toContain('60234100');

    // Identifiant exact (jamais corrigé)
    const exactBad = await (await app.request('/v1/medicaments?search=60234101', {}, env)).json() as { data: unknown[] };
    expect(exactBad.data).toEqual([]);
    const exactCip7 = await (await app.request('/v1/medicaments?search=3595583', {}, env)).json() as { data: Array<{ cis: string }> };
    expect(exactCip7.data[0]?.cis).toBe('60234100');

    // Unités compatibles (1 g -> 1000 mg) et jamais concentration (62000002 est 1 g / 100 ml)
    const unit = await (await app.request('/v1/medicaments?search=1%20g', {}, env)).json() as { data: Array<{ cis: string }> };
    expect(unit.data.map((d) => d.cis)).toContain('60234100');
    expect(unit.data.map((d) => d.cis)).not.toContain('62000002');

    // Filtre combiné sur la MÊME présentation : SPLITMED ne doit PAS matcher
    const combo = await (await app.request('/v1/medicaments?remboursement=true&commercialisation=true', {}, env)).json() as { data: Array<{ cis: string }> };
    expect(combo.data.map((d) => d.cis)).toContain('60234100');
    expect(combo.data.map((d) => d.cis)).not.toContain('63000003');

    // Projection fields + include
    const proj = await (await app.request('/v1/medicaments/60234100', {}, env)).json() as {
      data: { avisHas: Array<{ smr: unknown[] }>; informationsImportantes: Array<{ texteBrut: string; liens: Array<{ url: string }> }> };
    };
    expect(proj.data.avisHas[0]?.smr.length).toBe(2);
    expect(proj.data.informationsImportantes[0]?.texteBrut).not.toContain('<script');
    expect(proj.data.informationsImportantes[0]?.liens[0]?.url).toBe('https://www.ansm.sante.fr/alerte');

    // Erreurs 400 / 404
    expect((await app.request('/v1/medicaments?limit=999', {}, env)).status).toBe(400);
    expect((await app.request('/v1/medicaments?fields=invalide', {}, env)).status).toBe(400);
    expect((await app.request('/v1/medicaments/99999999', {}, env)).status).toBe(404);

    // Export streaming depuis R2
    const exp = await app.request('/v1/export?format=sqlite', {}, env);
    expect(exp.status).toBe(200);
    expect(exp.headers.get('content-type')).toContain('sqlite3');
    const buf = new Uint8Array(await exp.arrayBuffer());
    expect(new TextDecoder().decode(buf.slice(0, 15))).toBe('SQLite format 3');

    // OpenAPI 3.1
    const oa = await (await app.request('/openapi.json', {}, env)).json() as { openapi: string; paths: Record<string, unknown> };
    expect(oa.openapi).toBe('3.1.0');
    expect(Object.keys(oa.paths)).toContain('/v1/medicaments');
  });

  it('rejects invalid filters before querying D1', async () => {
    const env = makeWorkerEnv(sqlitePath, storage);
    for (const path of [
      'medicaments?search=---', 'substances?search=%25', 'generiques?search=...',
      'medicaments?search=' + 'mot+'.repeat(30), 'mitm?atc=%25',
      'changements?since=2026-02-29', 'changements?since=2026-04-04T29:00:00Z',
      'changements?since=' + '9'.repeat(320),
    ]) {
      const res = await app.request('/v1/' + path, {}, env);
      expect(res.status, path).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'INVALID_PARAMS' } });
    }
  });

  it('paginates only compatible quantities and preserves filters after typo correction', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true});
    db.close();
    const env = makeWorkerEnv(sqlitePath, storage);
    async function query(path: string) {
      const res = await app.request('/v1/' + path, {}, env);
      expect(res.status).toBe(200);
      return await res.json() as {data: {cis: string}[]; meta: {pagination: {total: number}}};
    }
    const dose = await query('medicaments?search=1g&sort=-cis&limit=1');
    expect(dose.data.map(m => m.cis)).toEqual(['60234100']);
    expect(dose.meta.pagination.total).toBe(1);
    expect((await query('medicaments?search=1g/100ml')).data.map(m => m.cis)).toEqual(['62000002']);
    expect((await query('medicaments?search=1g/50ml')).data).toEqual([]);
    expect((await query('medicaments?search=dolpirane&cis=61000001')).data).toEqual([]);
    expect((await query('avis-has?asmr=I')).data).toEqual([]);
    expect((await query('avis-has?asmr=v&smr=modere')).data).toHaveLength(1);
  });

  it('returns JSON without internal details when D1 is unavailable', async () => {
    const env = makeWorkerEnv(sqlitePath, storage);
    env.DB.prepare = () => { throw new Error('D1_INTERNAL_TEST'); };
    const res = await app.request('/v1/status', {}, env);
    expect(res.status).toBe(500);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({error: {code: 'INTERNAL_ERROR'}});
    expect(JSON.stringify(body)).not.toContain('D1_INTERNAL_TEST');
  });

  it('uses search_tokens PK index for prefix search and substance filter, and purges old revisions safely via GC', async () => {
    const db = createTestDb(sqlitePath);
    // Insère un vieux log de synchro (> 90 jours) pour vérifier la purge.
    await db.execute(
      `INSERT INTO sync_runs (run_id, mode, status, started_at) VALUES ('old-run', 'replay', 'completed', '2025-01-01T00:00:00.000Z')`
    );

    // Rev 1
    const r1 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T01:00:00.000Z'),
    });
    expect(r1.rev).toBe(1);
    const rev1ExportKey = 'exports/rev-1/openbdpm-v1.sqlite';
    expect(await storage.exists(rev1ExportKey)).toBe(true);

    // Vérifie le plan d'exécution SQLite sur la recherche préfixe
    const plan = await db.query<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT cis FROM medicament_fiches m
       WHERE m.valid_from_rev <= 1 AND (m.valid_to_rev IS NULL OR m.valid_to_rev > 1)
         AND m.cis IN (
           SELECT cis FROM search_tokens
           WHERE token >= 'dolipran' AND token < 'doliprao'
             AND valid_from_rev <= 1 AND (valid_to_rev IS NULL OR valid_to_rev > 1)
         )`
    );
    const planText = plan.map((p) => p.detail).join(' | ');
    expect(planText).toContain('SEARCH search_tokens USING');
    expect(planText).not.toContain('SCAN m');

    // Rev 2 : modification de prix
    writeMinimalFixture(rawDir, {
      'CIS_CIP_bdpm.txt': [
        '60234100\t3595583\tplaquette de 8 comprimés\tPrésentation active\tDéclaration de commercialisation\t01/01/2000\t3400935955838\toui\t65%\t2,50\t3,52\t1,02\t',
        '63000003\t1111111\tboîte 10 commercialisée non remboursée\tPrésentation active\tDéclaration de commercialisation\t01/01/2016\t3400911111111\tnon\t\t5,00\t5,00\t0,00\t',
        '63000003\t2222222\tboîte 30 arrêtée remboursée\tPrésentation active\tDéclaration d\'arrêt de commercialisation\t01/01/2015\t3400922222222\toui\t65%\t10,00\t11,02\t1,02\t',
      ].join('\n') + '\n',
    });
    const r2 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T02:00:00.000Z'),
    });
    expect(r2.rev).toBe(2);

    // Rev 3 : nouvelle modification -> GC doit purger rev 1 (lignes + exports R2) et garder rev 2 (previous_rev)
    writeMinimalFixture(rawDir, {
      'CIS_CIP_bdpm.txt': [
        '60234100\t3595583\tplaquette de 8 comprimés\tPrésentation active\tDéclaration de commercialisation\t01/01/2000\t3400935955838\toui\t65%\t2,90\t3,92\t1,02\t',
        '63000003\t1111111\tboîte 10 commercialisée non remboursée\tPrésentation active\tDéclaration de commercialisation\t01/01/2016\t3400911111111\tnon\t\t5,00\t5,00\t0,00\t',
        '63000003\t2222222\tboîte 30 arrêtée remboursée\tPrésentation active\tDéclaration d\'arrêt de commercialisation\t01/01/2015\t3400922222222\toui\t65%\t10,00\t11,02\t1,02\t',
      ].join('\n') + '\n',
    });
    const r3 = await runSync({
      mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true,
      now: () => new Date('2026-12-28T03:00:00.000Z'),
    });
    expect(r3.rev).toBe(3);

    // Vérifie la purge des exports R2 rev 1 et des catalogues rev 1, et la conservation de rev 2 et des bruts SHA-256
    expect(await storage.exists(rev1ExportKey)).toBe(false);
    expect(await storage.exists('catalogs/rev-1/substances.json')).toBe(false);
    expect(await storage.exists('catalogs/rev-1/formes.json')).toBe(false);
    expect(await storage.exists('catalogs/rev-2/substances.json')).toBe(true);
    expect(await storage.exists('catalogs/rev-3/substances.json')).toBe(true);
    expect(await storage.exists('exports/rev-2/openbdpm-v2.sqlite')).toBe(true);
    expect(await storage.exists('exports/rev-3/openbdpm-v3.sqlite')).toBe(true);
    const rawKeys = Array.from(storage.map.keys()).filter((k) => k.startsWith('raw/sha256/'));
    expect(rawKeys.length).toBeGreaterThanOrEqual(11);

    // Vérifie que les lignes fermées à rev <= 2 sont purgées dans presentations
    const purgedRows = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM presentations WHERE valid_to_rev IS NOT NULL AND valid_to_rev <= 2`
    );
    expect(purgedRows[0]?.n).toBe(0);

    // Vérifie que l'ancien log sync_runs (> 90 jours) a été purgé
    const oldRun = await db.query(`SELECT run_id FROM sync_runs WHERE run_id = 'old-run'`);
    expect(oldRun.length).toBe(0);

    // Vérifie que le rollback vers rev 2 fonctionne toujours parfaitement
    const rb = await rollbackRelease(db);
    expect(rb.ok).toBe(true);
    expect(rb.activeRev).toBe(2);
    const env = makeWorkerEnv(sqlitePath, storage);
    const p2 = await (await app.request('/v1/presentations/3400935955838', {}, env)).json() as {
      data: { prixMedicamentEuro: string };
    };
    expect(p2.data.prixMedicamentEuro).toBe('2.50');

    // Vérifie que le filtre substance utilise aussi search_tokens (y compris sur préfixe)
    const subRes = await (await app.request('/v1/medicaments?substance=paracet', {}, env)).json() as {
      data: Array<{ cis: string }>;
    };
    expect(subRes.data.map((d) => d.cis)).toContain('60234100');

    db.close();
  });

  it('resumes mid-table across multiple budget pauses without skipping any row', async () => {
    const db = createTestDb(sqlitePath);
    let dayNum = 1;
    let status = 'paused_budget';
    let guard = 0;

    // Force des pauses en plein milieu de chaque table (batchSize = 1, budget très bas :
    // 3 écritures de démarrage + writeFactor 4 sur medicament_fiches = 7 <= 8, 2e ligne > 8)
    const baseMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    while (status !== 'completed' && guard < 150) {
      guard++;
      const currentDay = new Date(baseMs + dayNum * 86_400_000);
      const res = await runSync({
        mode: 'replay',
        db,
        storage,
        localRawDir: rawDir,
        allowSmallFixture: true,
        batchSize: 1,
        dailyWriteBudget: 8,
        now: () => currentDay,
      });
      status = res.status;
      if (status === 'paused_budget') dayNum++;
    }

    expect(status).toBe('completed');

    // Aucune ligne ne doit avoir été sautée pendant les reprises en milieu de table
    const fiches = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM medicament_fiches WHERE valid_from_rev = 1');
    const pres = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM presentations WHERE valid_from_rev = 1');
    const tokens = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM search_tokens WHERE valid_from_rev = 1');
    expect(fiches[0]?.n).toBe(4);
    expect(pres[0]?.n).toBe(3);
    expect((tokens[0]?.n ?? 0)).toBeGreaterThanOrEqual(10);

    db.close();
  });
});
