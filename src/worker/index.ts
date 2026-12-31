import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { buildOpenApiSpec } from '../shared/openapi.js';
import {
  avisHasQuerySchema,
  changementsQuerySchema,
  cipParamSchema,
  cisParamSchema,
  disponibilitesQuerySchema,
  exportQuerySchema,
  generiquesQuerySchema,
  groupeIdParamSchema,
  infosImportantesQuerySchema,
  medicamentsQuerySchema,
  mitmQuerySchema,
  paginationQuerySchema,
  substancesQuerySchema,
} from '../shared/schemas.js';
import { normalizeText } from '../shared/normalize.js';
import {
  buildMeta,
  computeServiceStatus,
  getFullMedicamentFiche,
  loadActiveContext,
  mapAvisHasRow,
  mapDispoRow,
  mapInfoRow,
  mapPresentationRow,
  searchMedicaments,
  type ActiveContext,
} from './db.js';

type AppEnv = {
  Bindings: Env;
};

const app = new Hono<AppEnv>();

// Rate-limiter léger en mémoire par isolat (défense de première ligne sur Cloudflare Free).
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(key: string, limitPerMin: number): { allowed: boolean; retryAfter: number } {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (rateBuckets.size > 5000) rateBuckets.clear();
    rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    return { allowed: true, retryAfter: 0 };
  }
  bucket.count++;
  if (bucket.count > limitPerMin) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfter: 0 };
}

function errorResponse(
  ctx: ActiveContext | null,
  status: 400 | 404 | 429 | 500 | 503,
  code: string,
  message: string,
  details?: unknown
) {
  return {
    body: {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
      meta: ctx
        ? buildMeta(ctx)
        : { version: null, apiVersion: '1.0.0' },
    },
    status,
  };
}

// CORS public en lecture seule sans identifiants
app.use(
  '/v1/*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Accept'],
    exposeHeaders: ['ETag', 'Content-Disposition', 'X-OpenBDPM-Version', 'X-OpenBDPM-Source', 'Retry-After'],
    credentials: false,
    maxAge: 86400,
  })
);
app.use(
  '/openapi.json',
  cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'OPTIONS'],
    credentials: false,
  })
);

// Sécurité, en-têtes & journalisation sans requêtes de recherche ni URL complète
app.use('/v1/*', async (c, next) => {
  const start = Date.now();
  const ip = c.req.header('cf-connecting-ip') ?? 'local';
  const path = c.req.path;
  const isExport = path === '/v1/export';
  const limit = Number(
    isExport ? (c.env.EXPORT_RATE_LIMIT_PER_MIN || '10') : (c.env.RATE_LIMIT_PER_MIN || '90')
  );
  const rl = checkRateLimit(`${isExport ? 'exp' : 'api'}:${ip}`, Number.isFinite(limit) ? limit : 90);
  if (!rl.allowed) {
    c.header('Retry-After', String(rl.retryAfter));
    const e = errorResponse(null, 429, 'RATE_LIMITED', 'Trop de requêtes. Réessayez plus tard.');
    return c.json(e.body, e.status);
  }

  await next();

  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');

  // Log JSON structuré SANS query string ni terme de recherche.
  const normalizedRoute = path.replace(/\/\d{6,15}/g, '/:id');
  console.log(
    JSON.stringify({
      method: c.req.method,
      route: normalizedRoute,
      status: c.res.status,
      durationMs: Date.now() - start,
    })
  );
});

async function requireActiveRev(db: D1Database): Promise<{ ctx: ActiveContext; rev: number } | { ctx: ActiveContext; error: ReturnType<typeof errorResponse> }> {
  const ctx = await loadActiveContext(db);
  if (ctx.activeRev === null) {
    return {
      ctx,
      error: errorResponse(
        ctx,
        503,
        'SERVICE_UNAVAILABLE',
        'Aucune version valide des données BDPM n’est encore publiée.'
      ),
    };
  }
  return { ctx, rev: ctx.activeRev };
}

function buildVersionedCacheKey(reqUrl: string, rev: number): Request {
  const u = new URL(reqUrl);
  const sorted = new URLSearchParams(Array.from(u.searchParams.entries()).sort(([a], [b]) => a.localeCompare(b)));
  sorted.set('_rev', String(rev));
  sorted.set('_search', '3');
  u.search = sorted.toString();
  return new Request(u.toString(), { method: 'GET' });
}

// === OpenAPI 3.1.0 ===
app.get('/openapi.json', (c) => {
  const serverUrl = c.env.PUBLIC_API_URL || new URL(c.req.url).origin;
  return c.json(buildOpenApiSpec(serverUrl));
});

// === Status (JAMAIS mis en cache) ===
app.get('/v1/status', async (c) => {
  const ctx = await loadActiveContext(c.env.DB);
  c.header('Cache-Control', 'no-store, max-age=0');
  return c.json({
    data: computeServiceStatus(ctx),
    meta: buildMeta(ctx),
  });
});

// === Sources (JAMAIS mis en cache) ===
app.get('/v1/sources', async (c) => {
  const ctx = await loadActiveContext(c.env.DB);
  c.header('Cache-Control', 'no-store, max-age=0');
  let sources: unknown[] = [];
  if (ctx.manifestJson) {
    try {
      const m = JSON.parse(ctx.manifestJson) as { sources?: unknown[] };
      sources = m.sources ?? [];
    } catch {
      sources = [];
    }
  }
  return c.json({
    data: sources,
    meta: buildMeta(ctx),
  });
});

// === GET /v1/medicaments ===
app.get('/v1/medicaments', async (c) => {
  const parsed = medicamentsQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres de requête invalides.', parsed.error.flatten());
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const ttl = Number(c.env.CACHE_TTL_SECONDS || '300');
  const cacheKey = buildVersionedCacheKey(c.req.url, active.rev);
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  if (cache && ttl > 0) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const { items, total } = await searchMedicaments(c.env.DB, active.rev, parsed.data);
  const resp = c.json({
    data: items,
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total }),
  });
  resp.headers.set('Cache-Control', `public, max-age=${ttl}`);
  if (cache && ttl > 0) {
    c.executionCtx.waitUntil(cache.put(cacheKey, resp.clone()));
  }
  return resp;
});

// === GET /v1/medicaments/:cis ===
app.get('/v1/medicaments/:cis', async (c) => {
  const cisCheck = cisParamSchema.safeParse(c.req.param('cis'));
  if (!cisCheck.success) {
    const e = errorResponse(null, 400, 'INVALID_CIS', cisCheck.error.issues[0]?.message ?? 'Code CIS invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const fiche = await getFullMedicamentFiche(c.env.DB, active.rev, cisCheck.data);
  if (!fiche) {
    const e = errorResponse(active.ctx, 404, 'NOT_FOUND', `Aucun médicament trouvé pour le code CIS ${cisCheck.data}.`);
    return c.json(e.body, e.status);
  }
  c.header('Cache-Control', `public, max-age=${c.env.CACHE_TTL_SECONDS || '300'}`);
  return c.json({ data: fiche, meta: buildMeta(active.ctx) });
});

// === GET /v1/medicaments/:cis/historique ===
app.get('/v1/medicaments/:cis/historique', async (c) => {
  const cisCheck = cisParamSchema.safeParse(c.req.param('cis'));
  const pag = paginationQuerySchema.safeParse(c.req.query());
  if (!cisCheck.success || !pag.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const offset = (pag.data.page - 1) * pag.data.limit;
  const countRow = await c.env.DB
    .prepare('SELECT COUNT(*) AS total FROM changes WHERE cis = ? AND rev <= ?')
    .bind(cisCheck.data, active.rev)
    .first<{ total: number }>();
  const { results } = await c.env.DB
    .prepare(
      `SELECT id, rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json
       FROM changes WHERE cis = ? AND rev <= ?
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .bind(cisCheck.data, active.rev, pag.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map((r) => ({
      id: r.id,
      version: r.rev,
      typeEntite: r.entity_type,
      identifiantEntite: r.entity_id,
      cis: r.cis,
      typeChangement: r.change_type,
      dateOfficielle: (r.date_officielle as string | null) ?? null,
      dateDetection: r.date_detection,
      resume: JSON.parse(String(r.summary_json || '{}')),
    })),
    meta: buildMeta(active.ctx, { page: pag.data.page, limit: pag.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/presentations ===
app.get('/v1/presentations', async (c) => {
  const pag = paginationQuerySchema.safeParse(c.req.query());
  if (!pag.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Pagination invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const offset = (pag.data.page - 1) * pag.data.limit;
  const countRow = await c.env.DB
    .prepare('SELECT COUNT(*) AS total FROM presentations WHERE valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)')
    .bind(active.rev, active.rev)
    .first<{ total: number }>();
  const { results } = await c.env.DB
    .prepare(
      `SELECT cip13, cip7, cis, libelle, statut_administratif, etat_commercialisation,
              date_declaration, agrement_collectivites, taux_remboursement_raw,
              taux_remboursement_json, prix_ht, prix_public, honoraires,
              indications_remboursement, orphan_cis
       FROM presentations
       WHERE valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)
       ORDER BY cip13 ASC LIMIT ? OFFSET ?`
    )
    .bind(active.rev, active.rev, pag.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map(mapPresentationRow),
    meta: buildMeta(active.ctx, { page: pag.data.page, limit: pag.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/presentations/:cip (CIP7 ou CIP13) ===
app.get('/v1/presentations/:cip', async (c) => {
  const cipCheck = cipParamSchema.safeParse(c.req.param('cip'));
  if (!cipCheck.success) {
    const e = errorResponse(null, 400, 'INVALID_CIP', cipCheck.error.issues[0]?.message ?? 'Code CIP invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const col = cipCheck.data.length === 13 ? 'cip13' : 'cip7';
  const row = await c.env.DB
    .prepare(
      `SELECT cip13, cip7, cis, libelle, statut_administratif, etat_commercialisation,
              date_declaration, agrement_collectivites, taux_remboursement_raw,
              taux_remboursement_json, prix_ht, prix_public, honoraires,
              indications_remboursement, orphan_cis
       FROM presentations
       WHERE ${col} = ? AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)
       LIMIT 1`
    )
    .bind(cipCheck.data, active.rev, active.rev)
    .first<Record<string, unknown>>();

  if (!row) {
    const e = errorResponse(active.ctx, 404, 'NOT_FOUND', `Aucune présentation trouvée pour le code CIP ${cipCheck.data}.`);
    return c.json(e.body, e.status);
  }
  const presentation = mapPresentationRow(row);
  const specRow = await c.env.DB
    .prepare(
      `SELECT summary_json FROM medicament_fiches
       WHERE cis = ? AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?) LIMIT 1`
    )
    .bind(presentation.cis, active.rev, active.rev)
    .first<{ summary_json: string }>();

  return c.json({
    data: {
      ...presentation,
      medicament: specRow ? JSON.parse(specRow.summary_json) : null,
    },
    meta: buildMeta(active.ctx),
  });
});

// === GET /v1/substances ===
app.get('/v1/substances', async (c) => {
  const parsed = substancesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [active.rev, active.rev];
  if (parsed.data.search) {
    where.push('denomination_norm LIKE ?');
    params.push(`%${normalizeText(parsed.data.search)}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM (
      SELECT 1 FROM medicament_substances WHERE ${whereSql} GROUP BY code_substance, denomination, nature
    )`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT code_substance, denomination, nature, COUNT(DISTINCT cis) AS nb_specialites
       FROM medicament_substances WHERE ${whereSql}
       GROUP BY code_substance, denomination, nature
       ORDER BY denomination ASC, code_substance ASC, nature ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map((r) => ({
      codeSubstance: String(r.code_substance),
      denomination: String(r.denomination),
      nature: String(r.nature),
      nbSpecialites: Number(r.nb_specialites),
    })),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/generiques ===
app.get('/v1/generiques', async (c) => {
  const parsed = generiquesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [active.rev, active.rev];
  if (parsed.data.search) {
    where.push('groupe_libelle_norm LIKE ?');
    params.push(`%${normalizeText(parsed.data.search)}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM (
      SELECT 1 FROM generiques WHERE ${whereSql} GROUP BY groupe_id, groupe_libelle
    )`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT groupe_id, groupe_libelle, COUNT(*) AS nb_specialites
       FROM generiques WHERE ${whereSql}
       GROUP BY groupe_id, groupe_libelle
       ORDER BY CAST(groupe_id AS INTEGER) ASC, groupe_id ASC, groupe_libelle ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map((r) => ({
      groupeId: String(r.groupe_id),
      libelleGroupe: String(r.groupe_libelle),
      nbSpecialites: Number(r.nb_specialites),
    })),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/generiques/:groupeId ===
app.get('/v1/generiques/:groupeId', async (c) => {
  const idCheck = groupeIdParamSchema.safeParse(c.req.param('groupeId'));
  if (!idCheck.success) {
    const e = errorResponse(null, 400, 'INVALID_ID', 'Identifiant de groupe générique invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const { results } = await c.env.DB
    .prepare(
      `SELECT g.groupe_id, g.groupe_libelle, g.cis, g.type_generique, g.type_libelle, g.ordre_tri, g.orphan_cis, m.denomination
       FROM generiques g
       LEFT JOIN medicament_fiches m
         ON m.cis = g.cis AND m.valid_from_rev <= ? AND (m.valid_to_rev IS NULL OR m.valid_to_rev > ?)
       WHERE g.groupe_id = ? AND g.valid_from_rev <= ? AND (g.valid_to_rev IS NULL OR g.valid_to_rev > ?)
       ORDER BY CAST(g.ordre_tri AS INTEGER) ASC, g.cis ASC, g.type_generique ASC, g.ordre_tri ASC`
    )
    .bind(active.rev, active.rev, idCheck.data, active.rev, active.rev)
    .all<Record<string, unknown>>();

  if (results.length === 0) {
    const e = errorResponse(active.ctx, 404, 'NOT_FOUND', `Groupe générique ${idCheck.data} introuvable.`);
    return c.json(e.body, e.status);
  }
  return c.json({
    data: {
      groupeId: String(results[0]!.groupe_id),
      libelleGroupe: String(results[0]!.groupe_libelle),
      membres: results.map((r) => ({
        cis: String(r.cis),
        denomination: (r.denomination as string | null) ?? null,
        typeCode: String(r.type_generique),
        typeLibelle: String(r.type_libelle),
        ordreTri: String(r.ordre_tri),
        cisOrphelin: Number(r.orphan_cis) === 1,
      })),
    },
    meta: buildMeta(active.ctx),
  });
});

// === GET /v1/avis-has ===
app.get('/v1/avis-has', async (c) => {
  const parsed = avisHasQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [active.rev, active.rev];
  if (parsed.data.cis) { where.push('cis = ?'); params.push(parsed.data.cis); }
  if (parsed.data.dossier) { where.push('code_dossier_has = ?'); params.push(parsed.data.dossier); }
  // Comparer la valeur du niveau, jamais les autres champs ni le texte de l’avis.
  for (const key of ['smr', 'asmr'] as const) {
    const level = parsed.data[key];
    if (!level) continue;
    where.push(`EXISTS (
      SELECT 1 FROM json_each(${key}_json) entry
      WHERE lower(replace(replace(json_extract(entry.value, '$.valeur'), 'é', 'e'), 'É', 'e')) = ?
    )`);
    params.push(level.toLowerCase().replaceAll('é', 'e'));
  }

  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM avis_has WHERE ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT cis, code_dossier_has, smr_json, asmr_json, liens_ct_json, last_date_avis, orphan_cis
       FROM avis_has WHERE ${whereSql}
       ORDER BY last_date_avis DESC, cis ASC, code_dossier_has ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map(mapAvisHasRow),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/disponibilites ===
app.get('/v1/disponibilites', async (c) => {
  const parsed = disponibilitesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [active.rev, active.rev];
  if (parsed.data.statut) { where.push('code_statut = ?'); params.push(parsed.data.statut); }
  if (parsed.data.cis) { where.push('cis = ?'); params.push(parsed.data.cis); }

  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM disponibilites WHERE ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT cis, cip13, portee, code_statut, libelle_statut, date_debut,
              date_maj, date_remise_dispo, url_ansm, orphan_cis
       FROM disponibilites WHERE ${whereSql}
       ORDER BY date_maj DESC, cis ASC, row_key ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map(mapDispoRow),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/ruptures ===
app.get('/v1/ruptures', async (c) => {
  const pag = paginationQuerySchema.safeParse(c.req.query());
  if (!pag.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Pagination invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM disponibilites WHERE code_statut = '1' AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)`)
    .bind(active.rev, active.rev)
    .first<{ total: number }>();

  const offset = (pag.data.page - 1) * pag.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT cis, cip13, portee, code_statut, libelle_statut, date_debut,
              date_maj, date_remise_dispo, url_ansm, orphan_cis
       FROM disponibilites
       WHERE code_statut = '1' AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)
       ORDER BY date_maj DESC, cis ASC, row_key ASC
       LIMIT ? OFFSET ?`
    )
    .bind(active.rev, active.rev, pag.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map(mapDispoRow),
    meta: buildMeta(active.ctx, { page: pag.data.page, limit: pag.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/informations-importantes ===
app.get('/v1/informations-importantes', async (c) => {
  const parsed = infosImportantesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [active.rev, active.rev];
  if (parsed.data.cis) { where.push('cis = ?'); params.push(parsed.data.cis); }
  if (parsed.data.actives === true) {
    const todayIso = new Date().toISOString().slice(0, 10);
    where.push('(date_debut IS NULL OR date_debut <= ?) AND (date_fin IS NULL OR date_fin >= ?)');
    params.push(todayIso, todayIso);
  }

  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM infos_importantes WHERE ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT cis, date_debut, date_fin, texte_brut, liens_json, orphan_cis
       FROM infos_importantes WHERE ${whereSql}
       ORDER BY date_debut DESC, cis ASC, row_key ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map(mapInfoRow),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/mitm ===
app.get('/v1/mitm', async (c) => {
  const parsed = mitmQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [active.rev, active.rev];
  if (parsed.data.cis) { where.push('cis = ?'); params.push(parsed.data.cis); }
  if (parsed.data.atc) { where.push('UPPER(code_atc) LIKE ?'); params.push(`${parsed.data.atc.toUpperCase()}%`); }

  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM mitm WHERE ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT cis, code_atc, denomination, titulaire, exploitant, date_publication, url_bdpm, orphan_cis
       FROM mitm WHERE ${whereSql}
       ORDER BY cis ASC LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map((r) => ({
      cis: String(r.cis),
      codeAtc: (r.code_atc as string | null) ?? null,
      denomination: String(r.denomination),
      titulaire: (r.titulaire as string | null) ?? null,
      exploitant: (r.exploitant as string | null) ?? null,
      datePublication: (r.date_publication as string | null) ?? null,
      urlBdpm: (r.url_bdpm as string | null) ?? null,
      cisOrphelin: Number(r.orphan_cis) === 1,
    })),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/changements?since= ===
app.get('/v1/changements', async (c) => {
  const parsed = changementsQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', parsed.error.issues[0]?.message ?? 'Paramètre since invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const where = ['rev <= ?'];
  const params: Array<string | number> = [active.rev];
  if (parsed.data.since) {
    if (/^\d+$/.test(parsed.data.since)) {
      where.push('rev >= ?');
      params.push(Number(parsed.data.since));
    } else {
      where.push('date_detection >= ?');
      params.push(new Date(parsed.data.since).toISOString());
    }
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.env.DB
    .prepare(`SELECT COUNT(*) AS total FROM changes WHERE ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();

  const offset = (parsed.data.page - 1) * parsed.data.limit;
  const { results } = await c.env.DB
    .prepare(
      `SELECT id, rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json
       FROM changes WHERE ${whereSql}
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.data.limit, offset)
    .all<Record<string, unknown>>();

  return c.json({
    data: results.map((r) => ({
      id: r.id,
      version: r.rev,
      typeEntite: r.entity_type,
      identifiantEntite: r.entity_id,
      cis: (r.cis as string | null) ?? null,
      typeChangement: r.change_type,
      dateOfficielle: (r.date_officielle as string | null) ?? null,
      dateDetection: r.date_detection,
      resume: JSON.parse(String(r.summary_json || '{}')),
    })),
    meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: countRow?.total ?? 0 }),
  });
});

// === GET /v1/export?format=json|csv|sqlite (streaming depuis R2) ===
app.get('/v1/export', async (c) => {
  const parsed = exportQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_FORMAT', 'Format autorisé : json, csv ou sqlite.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c.env.DB);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const artifact = active.ctx.exports.find((exp) => exp.format === parsed.data.format);
  if (!artifact) {
    const e = errorResponse(active.ctx, 404, 'EXPORT_NOT_FOUND', `Export ${parsed.data.format} non disponible pour la révision ${active.rev}.`);
    return c.json(e.body, e.status);
  }

  const obj = await c.env.STORAGE.get(artifact.r2Key);
  if (!obj) {
    const e = errorResponse(active.ctx, 404, 'EXPORT_MISSING', 'Fichier d’export introuvable dans le stockage R2.');
    return c.json(e.body, e.status);
  }

  return new Response(obj.body, {
    status: 200,
    headers: {
      'Content-Type': artifact.contentType,
      'Content-Disposition': `attachment; filename="${artifact.filename}"`,
      'Content-Length': String(obj.size),
      'ETag': `"${artifact.sha256}"`,
      'X-OpenBDPM-Version': String(active.rev),
      'X-OpenBDPM-Source': 'https://base-donnees-publique.medicaments.gouv.fr/',
      'Cache-Control': 'public, max-age=3600',
    },
  });
});

// 404 propre sur toute route /v1/* inconnue
app.all('/v1/*', (c) => {
  const e = errorResponse(null, 404, 'NOT_FOUND', 'Route API introuvable.');
  return c.json(e.body, e.status);
});

// Même contrat JSON en cas d’erreur inattendue, sans divulguer SQL ou paramètres.
app.onError((error, c) => {
  console.error(JSON.stringify({ category: 'worker_error', type: error.name, route: c.req.routePath }));
  c.header('Cache-Control', 'no-store');
  const e = errorResponse(null, 500, 'INTERNAL_ERROR', 'Erreur interne. Réessayez plus tard.');
  return c.json(e.body, e.status);
});

export default app;
