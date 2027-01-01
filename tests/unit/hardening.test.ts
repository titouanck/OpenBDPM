import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BDPM_SOURCES, catalogR2Key } from '../../src/shared/constants.js';
import { normalizeText } from '../../src/shared/normalize.js';
import { qualiteResponseSchema } from '../../src/shared/schemas.js';
import { runSync } from '../../src/sync/engine.js';
import { checkD1UsageGuard, setServiceGuard } from '../../src/sync/guard.js';
import app, { buildCanonicalCacheKey, resetWorkerStateForTests } from '../../src/worker/index.js';
import { createTestDb, makeWorkerEnv, MemoryStorage } from './d1-shim.js';

function writeFixture(rawDir: string, overrides: Partial<Record<string, string>> = {}) {
  const defaults: Record<string, string> = {
    'CIS_bdpm.txt': [
      '60234100\tDOLIPRANE 1000 mg, comprimé\tcomprimé\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t01/01/2000\t\t\t SANOFI\tNon',
      '61000001\tPARACÉTAMOL BIO 500 mg, gélule\tgélule\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t10/05/2010\t\t\t LABO BIO\tOui',
      '62000002\tSOLU 1 g / 100 ml, solution injectable\tsolution injectable\tintraveineuse\tAutorisation active\tProcédure nationale\tCommercialisée\t15/06/2012\tWarning disponibilité\t\t LABO X\tNon',
      '63000003\tSPLITMED 10 mg, comprimé\tcomprimé\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t15/06/2015\t\t\t LABO Y\tNon',
      '64000004\tDOVITAMINE 50 mg, comprimé\tcomprimé\torale\tAutorisation active\tProcédure nationale\tCommercialisée\t15/06/2018\t\t\t LABO Z\tNon',
    ].join('\n') + '\n',
    'CIS_CIP_bdpm.txt': [
      '60234100\t3595583\tplaquette de 8 comprimés\tPrésentation active\tDéclaration de commercialisation\t01/01/2000\t3400935955838\toui\t65%\t2,18\t3,20\t1,02\t',
      '63000003\t1111111\tboîte 10 commercialisée non remboursée\tPrésentation active\tDéclaration de commercialisation\t01/01/2016\t3400911111111\tnon\t\t5,00\t5,00\t0,00\t',
      '63000003\t2222222\tboîte 30 arrêtée remboursée\tPrésentation active\tDéclaration d\'arrêt de commercialisation\t01/01/2015\t3400922222222\toui\t65%\t10,00\t11,02\t1,02\t',
    ].join('\n') + '\n',
    'CIS_COMPO_bdpm.txt': [
      '60234100\tcomprimé\t02202\tPARACÉTAMOL\t1000 mg\tun comprimé\tSA\t1',
      '61000001\tgélule\t02202\tPARACÉTAMOL\t500 mg\tune gélule\tSA\t1',
      '62000002\tsolution\t02202\tPARACÉTAMOL\t1 g\t100 ml\tSA\t1',
      '63000003\tcomprimé\t09999\tIBUPROFENE\t10 mg\tun comprimé\tFT\t1',
      '64000004\tcomprimé\t08888\tVITAMINE D\t50 mg\tun comprimé\tSA\t1',
    ].join('\n') + '\n',
    'CIS_HAS_SMR_bdpm.txt': [
      '60234100\tCT-1000\tInscription (CT)\t20240115\tImportant\tSMR important 1',
      '60234100\tCT-1000\tRenouvellement\t20250115\tModéré\tSMR modéré 2',
    ].join('\n') + '\n',
    'CIS_HAS_ASMR_bdpm.txt': '60234100\tCT-1000\tInscription (CT)\t20240115\tV\tPas d\'ASMR\n',
    'HAS_LiensPageCT_bdpm.txt': 'CT-1000\thttps://www.has-sante.fr/jcms/p_1000\n',
    'CIS_GENER_bdpm.txt': '42\tPARACÉTAMOL 1000 mg\t60234100\t0\t1\n',
    'CIS_CPD_bdpm.txt': '60234100\tsans ordonnance\n',
    'CIS_CIP_Dispo_Spec.txt': [
      '62000002\t\t1\tRupture de stock\t10/12/2026\t12/12/2026\t\thttps://ansm.sante.fr/rupture',
      '60234100\t3400935955838\t2\tTension d’approvisionnement\t11/12/2026\t13/12/2026\t\thttps://ansm.sante.fr/tension',
    ].join('\n') + '\n',
    'CIS_MITM.txt': '60234100\tN02BE01\tDOLIPRANE 1000 mg, comprimé\tSANOFI\tSANOFI\t01/02/2025\thttps://base-donnees-publique.medicaments.gouv.fr/extrait.php\n',
    'CIS_InfoImportantes.txt': '60234100\t2026-01-01\t2027-12-31\t<a href="https://www.ansm.sante.fr/alerte">Alerte</a>\n',
  };
  for (const spec of BDPM_SOURCES) {
    writeFileSync(join(rawDir, spec.filename), overrides[spec.filename] ?? defaults[spec.filename] ?? '', 'utf-8');
  }
}

describe('D1 cost hardening (V1.1)', () => {
  let tmpDir: string;
  let sqlitePath: string;
  let rawDir: string;
  let storage: MemoryStorage;

  beforeEach(() => {
    resetWorkerStateForTests();
    tmpDir = mkdtempSync(join(tmpdir(), 'openbdpm-hardening-'));
    sqlitePath = join(tmpDir, 'test.sqlite');
    rawDir = join(tmpDir, 'raw');
    mkdirSync(rawDir, { recursive: true });
    storage = new MemoryStorage();
    writeFixture(rawDir);
  });

  afterEach(() => {
    resetWorkerStateForTests();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves substances, generiques, disponibilites and ruptures from R2 catalogs with 0 D1 data queries', async () => {
    const db = createTestDb(sqlitePath);
    const res = await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    expect(res.status).toBe('completed');
    db.close();

    // Vérifie que les 4 catalogues R2 existent
    for (const name of ['substances', 'generiques', 'disponibilites', 'formes'] as const) {
      expect(await storage.exists(catalogR2Key(1, name))).toBe(true);
    }

    const env = makeWorkerEnv(sqlitePath, storage);
    const executedSql: string[] = [];
    const originalPrepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql: string) => {
      executedSql.push(sql);
      return originalPrepare(sql);
    };

    for (const path of [
      '/v1/substances',
      '/v1/substances?search=paracet',
      '/v1/generiques',
      '/v1/generiques?search=paracet',
      '/v1/disponibilites',
      '/v1/disponibilites?statut=1',
      '/v1/disponibilites?cis=60234100',
      '/v1/ruptures',
    ]) {
      executedSql.length = 0;
      const r = await app.request(path, {}, env);
      expect(r.status, path).toBe(200);
      const dataQueries = executedSql.filter((s) => !s.includes('FROM active_pointer'));
      expect(dataQueries, `Expected 0 D1 data queries for ${path}, got: ${dataQueries.join(' | ')}`).toEqual([]);
    }
  });

  it('uses indexes (no full table scan) for search, dosage, 2-char, forme, rupture, avis-has, mitm and changements', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });

    const explain = async (sql: string) =>
      (await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)).map((r) => r.detail).join(' | ');

    // 1. Dosage indexé (kind = 4)
    const dosePlan = await explain(
      `SELECT m.cis FROM medicament_fiches m
       WHERE m.valid_from_rev <= 1 AND (m.valid_to_rev IS NULL OR m.valid_to_rev > 1)
         AND m.cis IN (SELECT cis FROM search_tokens WHERE token = '=d:mass:1000000:' AND kind = 4 AND valid_from_rev <= 1 AND (valid_to_rev IS NULL OR valid_to_rev > 1))`
    );
    expect(dosePlan).toContain('SEARCH search_tokens USING');
    expect(dosePlan).not.toContain('SCAN m');

    // 2. Préfixe 2 caractères indexé
    const twoCharPlan = await explain(
      `SELECT m.cis FROM medicament_fiches m
       WHERE m.valid_from_rev <= 1 AND (m.valid_to_rev IS NULL OR m.valid_to_rev > 1)
         AND m.cis IN (SELECT cis FROM search_tokens WHERE token >= 'do' AND token < 'dp' AND valid_from_rev <= 1 AND (valid_to_rev IS NULL OR valid_to_rev > 1))`
    );
    expect(twoCharPlan).toContain('SEARCH search_tokens USING');
    expect(twoCharPlan).not.toContain('SCAN m');

    // 3. Entier exact (=n:100) indexé
    const numPlan = await explain(
      `SELECT m.cis FROM medicament_fiches m
       WHERE m.valid_from_rev <= 1 AND (m.valid_to_rev IS NULL OR m.valid_to_rev > 1)
         AND m.cis IN (SELECT cis FROM search_tokens WHERE token = '=n:50' AND kind IN (1, 2, 3) AND valid_from_rev <= 1 AND (valid_to_rev IS NULL OR valid_to_rev > 1))`
    );
    expect(numPlan).toContain('SEARCH search_tokens USING');

    // 4. Forme via idx_fiches_forme
    const formePlan = await explain(
      `SELECT m.cis FROM medicament_fiches m
       WHERE m.valid_from_rev <= 1 AND (m.valid_to_rev IS NULL OR m.valid_to_rev > 1)
         AND m.forme_norm IN (SELECT value FROM json_each('["comprime"]'))`
    );
    expect(formePlan).toContain('idx_fiches_forme');

    // 5. Rupture via index partiel idx_fiches_rupture
    const rupturePlan = await explain(
      `SELECT m.cis FROM medicament_fiches m
       WHERE m.valid_from_rev <= 1 AND (m.valid_to_rev IS NULL OR m.valid_to_rev > 1)
         AND m.has_rupture = 1
       ORDER BY m.denomination_norm ASC, m.cis ASC LIMIT 20`
    );
    expect(rupturePlan).toContain('idx_fiches_rupture');

    // 6. Avis HAS via avis_has_levels PK (sans SCAN avis_has ni json_each)
    const avisPlan = await explain(
      `SELECT a.cis FROM avis_has_levels l
       JOIN avis_has a ON a.cis = l.cis AND a.code_dossier_has = l.code_dossier_has
         AND a.valid_from_rev <= 1 AND (a.valid_to_rev IS NULL OR a.valid_to_rev > 1)
       WHERE l.kind = 'asmr' AND l.level_norm = 'v'
         AND l.valid_from_rev <= 1 AND (l.valid_to_rev IS NULL OR l.valid_to_rev > 1)
       ORDER BY l.last_date_avis DESC, l.cis ASC, l.code_dossier_has ASC LIMIT 20`
    );
    expect(avisPlan).toContain('SEARCH l USING');
    expect(avisPlan).not.toContain('SCAN a');
    expect(avisPlan).not.toContain('json_each');

    // 7. MITM ATC via idx_mitm_atc
    const mitmPlan = await explain(
      `SELECT cis FROM mitm
       WHERE valid_from_rev <= 1 AND (valid_to_rev IS NULL OR valid_to_rev > 1)
         AND code_atc COLLATE NOCASE >= 'N02' AND code_atc COLLATE NOCASE < 'N03'`
    );
    expect(mitmPlan).toContain('idx_mitm_atc');

    // 8. Changements par date via index (idx_changes_date ou idx_changes_rev selon cardinalité)
    const chPlan = await explain(
      `SELECT id FROM changes WHERE rev <= 1 AND date_detection >= '2026-12-01T00:00:00.000Z'`
    );
    expect(chPlan).toMatch(/SEARCH changes USING INDEX idx_changes_(date|rev)/);

    db.close();
  });

  it('enforces minimum 2 alphanumeric chars on /v1/medicaments search/substance while keeping 1g, asmr=I, atc=N valid', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    db.close();
    const env = makeWorkerEnv(sqlitePath, storage);

    expect((await app.request('/v1/medicaments?search=a', {}, env)).status).toBe(400);
    expect((await app.request('/v1/medicaments?substance=x', {}, env)).status).toBe(400);

    expect((await app.request('/v1/medicaments?search=1g', {}, env)).status).toBe(200);
    expect((await app.request('/v1/medicaments?search=do', {}, env)).status).toBe(200);
    expect((await app.request('/v1/medicaments?forme=comprime', {}, env)).status).toBe(200);
    expect((await app.request('/v1/medicaments?forme=inexistante', {}, env)).status).toBe(200);
    expect((await app.request('/v1/avis-has?asmr=I', {}, env)).status).toBe(200);
    expect((await app.request('/v1/mitm?atc=N', {}, env)).status).toBe(200);
  });

  it('builds canonical cache keys ignoring unknown query params and case differences', () => {
    const k1 = buildCanonicalCacheKey('https://openbdpm.korch.app', '/v1/medicaments', 2, {
      search: normalizeText('doliprane'),
      limit: 20,
      page: 1,
    });
    const k2 = buildCanonicalCacheKey('https://openbdpm.korch.app', '/v1/medicaments', 2, {
      page: 1,
      search: normalizeText('DOLIPRANE'),
      limit: 20,
      cb: undefined,
    });
    expect(k1.url).toBe(k2.url);
    expect(k1.url).toContain('_rev=2');
    expect(k1.url).toContain('_v=6');
  });

  it('applies differentiated minute and daily rate limits with proper headers', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    db.close();

    const env = makeWorkerEnv(sqlitePath, storage, {
      SEARCH_RATE_LIMIT_PER_MIN: '2',
      SEARCH_DAILY_LIMIT_PER_IP: '10',
      DETAIL_RATE_LIMIT_PER_MIN: '5',
      DETAIL_DAILY_LIMIT_PER_IP: '10',
    });

    const ip = { 'cf-connecting-ip': '203.0.113.10' };
    expect((await app.request('/v1/medicaments?search=doliprane', { headers: ip }, env)).status).toBe(200);
    expect((await app.request('/v1/medicaments?search=doliprane', { headers: ip }, env)).status).toBe(200);
    const blockedMin = await app.request('/v1/medicaments?search=doliprane', { headers: ip }, env);
    expect(blockedMin.status).toBe(429);
    expect(blockedMin.headers.get('X-RateLimit-Scope')).toBe('minute');
    expect(blockedMin.headers.get('Retry-After')).toBeTruthy();

    // Les fiches ont une limite distincte et supérieure
    for (let i = 0; i < 4; i++) {
      expect((await app.request('/v1/medicaments/60234100', { headers: ip }, env)).status).toBe(200);
    }

    // Limite journalière
    resetWorkerStateForTests();
    const dailyEnv = makeWorkerEnv(sqlitePath, storage, {
      SEARCH_RATE_LIMIT_PER_MIN: '100',
      SEARCH_DAILY_LIMIT_PER_IP: '2',
    });
    expect((await app.request('/v1/medicaments?search=doliprane', { headers: ip }, dailyEnv)).status).toBe(200);
    expect((await app.request('/v1/medicaments?search=doliprane', { headers: ip }, dailyEnv)).status).toBe(200);
    const blockedDay = await app.request('/v1/medicaments?search=doliprane', { headers: ip }, dailyEnv);
    expect(blockedDay.status).toBe(429);
    expect(blockedDay.headers.get('X-RateLimit-Scope')).toBe('day');
    expect(blockedDay.headers.get('X-RateLimit-Limit')).toBe('2');
  });

  it('activates degraded_readonly protection selectively on D1 list/search routes', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    await setServiceGuard(db, { mode: 'degraded_readonly', reason: 'Test protection' });
    db.close();

    const env = makeWorkerEnv(sqlitePath, storage);

    const status = await (await app.request('/v1/status', {}, env)).json() as { data: { protectionActive: boolean } };
    expect(status.data.protectionActive).toBe(true);

    // Listes/recherches D1 protégées -> 503 SERVICE_PROTECTED
    const blocked = await app.request('/v1/medicaments?search=doliprane', {}, env);
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({ error: { code: 'SERVICE_PROTECTED' } });
    expect((await app.request('/v1/avis-has', {}, env)).status).toBe(503);
    expect((await app.request('/v1/presentations', {}, env)).status).toBe(503);

    // Routes résilientes toujours en 200
    for (const okPath of [
      '/v1/export?format=sqlite',
      '/v1/substances',
      '/v1/generiques',
      '/v1/disponibilites',
      '/v1/ruptures',
      '/v1/medicaments/60234100',
      '/v1/presentations/3400935955838',
      '/v1/generiques/42',
    ]) {
      expect((await app.request(okPath, {}, env)).status, okPath).toBe(200);
    }
  });

  it('checks D1 GraphQL analytics guard: triggers above threshold, skips non-blocking on 403', async () => {
    const db = createTestDb(sqlitePath);
    const webhookSpy = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));

    // 1. Erreur 403 -> warning non bloquant, mode reste normal
    const fetch403 = vi.fn().mockResolvedValue(new Response('forbidden', { status: 403 }));
    const skipped = await checkD1UsageGuard({
      db,
      accountId: 'acc',
      databaseId: 'db',
      apiToken: 'tok',
      fetchImpl: fetch403 as unknown as typeof fetch,
    });
    expect(skipped.checked).toBe(false);
    expect(skipped.triggered).toBe(false);
    expect(skipped.mode).toBe('normal');

    // 2. Seuil dépassé -> active degraded_readonly + webhook
    const fetchHigh = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('graphql')) {
        return new Response(
          JSON.stringify({
            data: {
              viewer: {
                accounts: [{
                  last24h: [{ sum: { rowsRead: 600_000_000 } }],
                  monthToDate: [{ sum: { rowsRead: 1_000_000_000 } }],
                }],
              },
            },
          }),
          { status: 200 }
        );
      }
      return webhookSpy(url);
    });
    const triggered = await checkD1UsageGuard({
      db,
      accountId: 'acc',
      databaseId: 'db',
      apiToken: 'tok',
      dailyReadThreshold: 500_000_000,
      alertWebhookUrl: 'https://hooks.example.test/alert',
      fetchImpl: fetchHigh as unknown as typeof fetch,
    });
    expect(triggered.checked).toBe(true);
    expect(triggered.triggered).toBe(true);
    expect(triggered.mode).toBe('degraded_readonly');
    expect(webhookSpy).toHaveBeenCalledTimes(1);

    db.close();
  });

  it('falls back cleanly to D1 when parser_version is 1.0.0 and R2 catalogs are absent', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    // Simule une ancienne révision 1.0.0 sans catalogues R2
    await db.execute(`UPDATE releases SET parser_version = '1.0.0' WHERE rev = 1`);
    for (const name of ['substances', 'generiques', 'disponibilites', 'formes'] as const) {
      await storage.delete(catalogR2Key(1, name));
    }
    db.close();

    const env = makeWorkerEnv(sqlitePath, storage);
    expect((await app.request('/v1/substances?search=paracet', {}, env)).status).toBe(200);
    expect((await app.request('/v1/generiques', {}, env)).status).toBe(200);
    expect((await app.request('/v1/disponibilites', {}, env)).status).toBe(200);
    expect((await app.request('/v1/ruptures', {}, env)).status).toBe(200);
    expect((await app.request('/v1/medicaments?search=doliprane&remboursement=true&commercialisation=true', {}, env)).status).toBe(200);
    expect((await app.request('/v1/avis-has?asmr=v', {}, env)).status).toBe(200);
  });

  it('supports ETag / If-None-Match 304 on /v1/export without hitting R2', async () => {
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    db.close();

    const env = makeWorkerEnv(sqlitePath, storage);
    const first = await app.request('/v1/export?format=sqlite', {}, env);
    expect(first.status).toBe(200);
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();

    const getSpy = vi.spyOn(env.STORAGE, 'get');
    const second = await app.request('/v1/export?format=sqlite', { headers: { 'If-None-Match': etag! } }, env);
    expect(second.status).toBe(304);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('exposes /v1/qualite with schema validation, cache headers, OpenAPI entry and degraded_readonly availability', async () => {
    writeFixture(rawDir, {
      'HAS_LiensPageCT_bdpm.txt': 'CT-1000\thttps://www.has-sante.fr/jcms/p_1000\nCT-ORPHELIN\thttps://www.has-sante.fr/jcms/p_9999\n',
      'CIS_CPD_bdpm.txt': '60234100\tsans ordonnance\n\n',
      'CIS_CIP_Dispo_Spec.txt': [
        '62000002\t\t1\tRupture de stock\t10/12/2026\t12/12/2026\t\thttps://ansm.sante.fr/rupture',
        '62000002\t\t1\tRupture de stock\t10/12/2026\t12/12/2026\t\thttps://ansm.sante.fr/rupture',
      ].join('\n') + '\n',
    });
    const db = createTestDb(sqlitePath);
    await runSync({ mode: 'replay', db, storage, localRawDir: rawDir, allowSmallFixture: true });
    await setServiceGuard(db, { mode: 'degraded_readonly', reason: 'Test protection' });
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO uptime_checks (checked_at, ok, http_status, api_state, latency_ms, error_message) VALUES (?, 1, 200, 'ok', 60, NULL), (?, 1, 200, 'ok', 80, NULL)`,
      [nowIso, nowIso]
    );
    db.close();

    const env = makeWorkerEnv(sqlitePath, storage, {
      CACHE_TTL_SECONDS: '300',
      EDGE_CACHE_TTL_SECONDS: '86400',
    });
    const res = await app.request('/v1/qualite', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('s-maxage=86400');
    const parsed = qualiteResponseSchema.parse(await res.json());
    expect(parsed.data.resume.nbFichiersSources).toBe(11);
    expect(parsed.data.fichiers).toHaveLength(11);
    expect(parsed.data.resume.doublonsDedupliques).toBe(1);
    expect(parsed.data.resume.lignesVides).toBe(1);
    const codes = new Set(parsed.data.anomalies.map((a) => a.code));
    expect(codes.has('DUPLICATE_LINES')).toBe(true);
    expect(codes.has('EMPTY_LINES')).toBe(true);
    expect(codes.has('ORPHAN_HAS_DOSSIERS')).toBe(true);
    expect(parsed.data.fiabiliteSynchro30j?.fenetreJours).toBe(30);
    expect(parsed.data.fiabiliteSynchro30j?.tauxReussitePct).toBe(100);
    expect(parsed.data.fiabiliteSynchro30j?.cyclesReussis).toBeGreaterThanOrEqual(1);
    expect(parsed.data.disponibilite30j?.fenetreJours).toBe(30);
    expect(parsed.data.disponibilite30j?.controlesTotal).toBe(2);
    expect(parsed.data.disponibilite30j?.disponibilitePct).toBe(100);
    expect(parsed.data.disponibilite30j?.latenceMoyenneMs).toBe(70);

    const oa = await (await app.request('/openapi.json', {}, env)).json() as { paths: Record<string, unknown> };
    expect(Object.keys(oa.paths)).toContain('/v1/qualite');
  });
});
