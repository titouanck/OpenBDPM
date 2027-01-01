import { Hono, type Context } from 'hono';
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
import type {
  DisponibiliteCatalogItem,
  GeneriqueGroupCatalogItem,
  SubstanceCatalogItem,
} from '../shared/types.js';
import { clearCatalogCache, loadCatalog } from './catalogs.js';
import {
  buildMeta,
  buildQualiteReport,
  clearActiveContextCache,
  computeServiceStatus,
  getFullMedicamentFiche,
  loadActiveContext,
  loadCachedActiveContext,
  loadSyncReliability30d,
  loadUptimeStats30d,
  mapDispoRow,
  mapInfoRow,
  mapPresentationRow,
  prefixUpperBound,
  queryAvisHas,
  searchMedicaments,
  type ActiveContext,
} from './db.js';

type AppEnv = {
  Bindings: Env;
};

type RateCategory = 'search' | 'detail' | 'export' | 'list';

const app = new Hono<AppEnv>();

// Rate-limiter en mémoire par isolat (minute + jour UTC par IP et catégorie).
const rateMinuteBuckets = new Map<string, { count: number; resetAt: number }>();
const rateDailyBuckets = new Map<string, { count: number; resetAt: number }>();

export function resetWorkerStateForTests(): void {
  rateMinuteBuckets.clear();
  rateDailyBuckets.clear();
  clearActiveContextCache();
  clearCatalogCache();
}

function numConfig(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function nextUtcMidnightMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
}

function classifyRateCategory(path: string): RateCategory {
  if (path === '/v1/export') return 'export';
  if (
    path === '/v1/status' ||
    path === '/v1/sources' ||
    /^\/v1\/(medicaments|presentations|generiques)\/[^/]+$/.test(path)
  ) {
    return 'detail';
  }
  if (path === '/v1/medicaments') return 'search';
  return 'list';
}

function getCategoryLimits(env: Env, category: RateCategory): { perMin: number; perDay: number } {
  switch (category) {
    case 'detail':
      return {
        perMin: numConfig(env.DETAIL_RATE_LIMIT_PER_MIN, 300),
        perDay: numConfig(env.DETAIL_DAILY_LIMIT_PER_IP, 10_000),
      };
    case 'search':
      return {
        perMin: numConfig(env.SEARCH_RATE_LIMIT_PER_MIN, 60),
        perDay: numConfig(env.SEARCH_DAILY_LIMIT_PER_IP, 2_000),
      };
    case 'export':
      return {
        perMin: numConfig(env.EXPORT_RATE_LIMIT_PER_MIN, 10),
        perDay: numConfig(env.EXPORT_DAILY_LIMIT_PER_IP, 30),
      };
    case 'list':
      return {
        perMin: numConfig(env.RATE_LIMIT_PER_MIN, 90),
        perDay: numConfig(env.LIST_DAILY_LIMIT_PER_IP, 3_000),
      };
  }
}

function checkRateLimit(
  category: RateCategory,
  ip: string,
  limits: { perMin: number; perDay: number },
  nowMs: number = Date.now()
): { allowed: boolean; retryAfter: number; limit: number; scope: 'minute' | 'day' } {
  const minKey = `${category}:${ip}`;
  let minBucket = rateMinuteBuckets.get(minKey);
  if (!minBucket || nowMs >= minBucket.resetAt) {
    if (rateMinuteBuckets.size > 5000) rateMinuteBuckets.clear();
    minBucket = { count: 0, resetAt: nowMs + 60_000 };
    rateMinuteBuckets.set(minKey, minBucket);
  }
  minBucket.count++;
  if (minBucket.count > limits.perMin) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((minBucket.resetAt - nowMs) / 1000)),
      limit: limits.perMin,
      scope: 'minute',
    };
  }

  const utcDay = new Date(nowMs).toISOString().slice(0, 10);
  const dayKey = `${category}:${ip}:${utcDay}`;
  let dayBucket = rateDailyBuckets.get(dayKey);
  if (!dayBucket || nowMs >= dayBucket.resetAt) {
    if (rateDailyBuckets.size > 10_000) rateDailyBuckets.clear();
    dayBucket = { count: 0, resetAt: nextUtcMidnightMs(nowMs) };
    rateDailyBuckets.set(dayKey, dayBucket);
  }
  dayBucket.count++;
  if (dayBucket.count > limits.perDay) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((dayBucket.resetAt - nowMs) / 1000)),
      limit: limits.perDay,
      scope: 'day',
    };
  }

  return { allowed: true, retryAfter: 0, limit: limits.perMin, scope: 'minute' };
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

function getCacheTtls(env: Env): { browserTtl: number; edgeTtl: number; useCache: boolean } {
  const browserTtl = numConfig(env.CACHE_TTL_SECONDS, 300);
  const edgeTtl = numConfig(env.EDGE_CACHE_TTL_SECONDS, 86_400);
  return {
    browserTtl,
    edgeTtl,
    useCache: browserTtl > 0 && edgeTtl > 0,
  };
}

function getEdgeCache(): Cache | null {
  return typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
}

function getWaitUntil(c: Context<AppEnv>): ((p: Promise<unknown>) => void) | undefined {
  return (p: Promise<unknown>) => {
    try {
      c.executionCtx.waitUntil(p);
    } catch {
      // Appel direct (ex. app.request() en test sans ExecutionContext)
    }
  };
}

export function buildCanonicalCacheKey(
  origin: string,
  path: string,
  rev: number,
  params: Record<string, string | number | boolean | undefined>
): Request {
  const u = new URL(path, origin);
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => [k, String(v)] as [string, string])
    .sort(([a], [b]) => a.localeCompare(b));
  const sorted = new URLSearchParams(entries);
  sorted.set('_rev', String(rev));
  sorted.set('_v', '6');
  u.search = sorted.toString();
  return new Request(u.toString(), { method: 'GET' });
}

function normalizeListParam(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return Array.from(new Set(raw.split(',').map((s) => s.trim()).filter(Boolean)))
    .sort()
    .join(',');
}

async function withEdgeCache(
  c: Context<AppEnv>,
  ctx: ActiveContext,
  rev: number,
  canonicalParams: Record<string, string | number | boolean | undefined>,
  options: { protectedWhenDegraded?: boolean },
  handler: () => Promise<Response>
): Promise<Response> {
  const { browserTtl, edgeTtl, useCache } = getCacheTtls(c.env);
  const cache = useCache ? getEdgeCache() : null;
  const origin = new URL(c.req.url).origin;
  const cacheKey = cache ? buildCanonicalCacheKey(origin, c.req.path, rev, canonicalParams) : null;

  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  if (options.protectedWhenDegraded && ctx.guardMode === 'degraded_readonly') {
    const e = errorResponse(
      ctx,
      503,
      'SERVICE_PROTECTED',
      'Mode protection temporairement actif sur les listes et recherches dynamiques. Utilisez les fiches directes (/v1/medicaments/:cis) ou l’export complet (/v1/export).'
    );
    const resp = c.json(e.body, e.status);
    resp.headers.set('Cache-Control', 'no-store, max-age=0');
    return resp;
  }

  const resp = await handler();
  if (resp.status === 200) {
    resp.headers.set('Cache-Control', `public, max-age=${browserTtl}, s-maxage=${edgeTtl}`);
    if (cache && cacheKey) {
      const waitUntil = getWaitUntil(c);
      if (waitUntil) waitUntil(cache.put(cacheKey, resp.clone()));
    }
  }
  return resp;
}

// CORS public en lecture seule sans identifiants
app.use(
  '/v1/*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Accept', 'If-None-Match'],
    exposeHeaders: [
      'ETag',
      'Content-Disposition',
      'X-OpenBDPM-Version',
      'X-OpenBDPM-Source',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Scope',
    ],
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

// Sécurité, rate-limit différencié (min + jour UTC) & journalisation sans query string
app.use('/v1/*', async (c, next) => {
  const start = Date.now();
  const ip = c.req.header('cf-connecting-ip') ?? 'local';
  const path = c.req.path;
  const category = classifyRateCategory(path);
  const limits = getCategoryLimits(c.env, category);
  const rl = checkRateLimit(category, ip, limits);
  if (!rl.allowed) {
    c.header('Retry-After', String(rl.retryAfter));
    c.header('X-RateLimit-Limit', String(rl.limit));
    c.header('X-RateLimit-Remaining', '0');
    c.header('X-RateLimit-Scope', rl.scope);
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

async function requireActiveRev(
  c: Context<AppEnv>
): Promise<{ ctx: ActiveContext; rev: number } | { ctx: ActiveContext; error: ReturnType<typeof errorResponse> }> {
  const { useCache } = getCacheTtls(c.env);
  const ctx = await loadCachedActiveContext(c.env.DB, useCache ? 30_000 : 0);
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

// === OpenAPI 3.1.0 ===
app.get('/openapi.json', (c) => {
  const serverUrl = c.env.PUBLIC_API_URL || new URL(c.req.url).origin;
  c.header('Cache-Control', 'public, max-age=3600');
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

// === Qualité & intégrité des données BDPM (mis en cache par révision) ===
app.get('/v1/qualite', async (c) => {
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(c, active.ctx, active.rev, {}, { protectedWhenDegraded: false }, async () => {
    const [fiabilite, disponibilite] = await Promise.all([
      loadSyncReliability30d(c.env.DB),
      loadUptimeStats30d(c.env.DB),
    ]);
    return c.json({
      data: buildQualiteReport(active.ctx, fiabilite, disponibilite),
      meta: buildMeta(active.ctx),
    });
  });
});

// === GET /v1/medicaments ===
app.get('/v1/medicaments', async (c) => {
  const parsed = medicamentsQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres de requête invalides.', parsed.error.flatten());
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const q = parsed.data;
  const canonical = {
    search: q.search ? normalizeText(q.search) : undefined,
    cis: normalizeListParam(q.cis),
    substance: q.substance ? normalizeText(q.substance) : undefined,
    forme: q.forme ? normalizeText(q.forme) : undefined,
    voie: q.voie ? normalizeText(q.voie) : undefined,
    remboursement: q.remboursement,
    commercialisation: q.commercialisation,
    generique: q.generique,
    rupture: q.rupture,
    mitm: q.mitm,
    fields: normalizeListParam(q.fields),
    include: normalizeListParam(q.include),
    sort: q.sort,
    page: q.page,
    limit: q.limit,
  };

  return withEdgeCache(c, active.ctx, active.rev, canonical, { protectedWhenDegraded: true }, async () => {
    const { useCache } = getCacheTtls(c.env);
    const formesCatalog = q.forme
      ? await loadCatalog<string[]>(c.env.STORAGE, active.rev, 'formes', useCache, getWaitUntil(c))
      : null;

    const { items, total } = await searchMedicaments(c.env.DB, active.rev, q, {
      parserVersion: active.ctx.parserVersion,
      counts: active.ctx.counts,
      formesCatalog,
    });
    return c.json({
      data: items,
      meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total }),
    });
  });
});

// === GET /v1/medicaments/:cis ===
app.get('/v1/medicaments/:cis', async (c) => {
  const cisCheck = cisParamSchema.safeParse(c.req.param('cis'));
  if (!cisCheck.success) {
    const e = errorResponse(null, 400, 'INVALID_CIS', cisCheck.error.issues[0]?.message ?? 'Code CIS invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(c, active.ctx, active.rev, {}, { protectedWhenDegraded: false }, async () => {
    const fiche = await getFullMedicamentFiche(c.env.DB, active.rev, cisCheck.data);
    if (!fiche) {
      const e = errorResponse(active.ctx, 404, 'NOT_FOUND', `Aucun médicament trouvé pour le code CIS ${cisCheck.data}.`);
      return c.json(e.body, e.status);
    }
    return c.json({ data: fiche, meta: buildMeta(active.ctx) });
  });
});

// === GET /v1/medicaments/:cis/historique ===
app.get('/v1/medicaments/:cis/historique', async (c) => {
  const cisCheck = cisParamSchema.safeParse(c.req.param('cis'));
  const pag = paginationQuerySchema.safeParse(c.req.query());
  if (!cisCheck.success || !pag.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { page: pag.data.page, limit: pag.data.limit },
    { protectedWhenDegraded: false },
    async () => {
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
    }
  );
});

// === GET /v1/presentations ===
app.get('/v1/presentations', async (c) => {
  const pag = paginationQuerySchema.safeParse(c.req.query());
  if (!pag.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Pagination invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { page: pag.data.page, limit: pag.data.limit },
    { protectedWhenDegraded: true },
    async () => {
      const offset = (pag.data.page - 1) * pag.data.limit;
      let total: number;
      if (active.ctx.counts?.presentations !== undefined) {
        total = active.ctx.counts.presentations;
      } else {
        const countRow = await c.env.DB
          .prepare('SELECT COUNT(*) AS total FROM presentations WHERE valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)')
          .bind(active.rev, active.rev)
          .first<{ total: number }>();
        total = countRow?.total ?? 0;
      }
      if (offset >= total) {
        return c.json({
          data: [],
          meta: buildMeta(active.ctx, { page: pag.data.page, limit: pag.data.limit, total }),
        });
      }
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
        meta: buildMeta(active.ctx, { page: pag.data.page, limit: pag.data.limit, total }),
      });
    }
  );
});

// === GET /v1/presentations/:cip (CIP7 ou CIP13) ===
app.get('/v1/presentations/:cip', async (c) => {
  const cipCheck = cipParamSchema.safeParse(c.req.param('cip'));
  if (!cipCheck.success) {
    const e = errorResponse(null, 400, 'INVALID_CIP', cipCheck.error.issues[0]?.message ?? 'Code CIP invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(c, active.ctx, active.rev, {}, { protectedWhenDegraded: false }, async () => {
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
});

// === GET /v1/substances (catalogue R2 en RAM, repli D1) ===
app.get('/v1/substances', async (c) => {
  const parsed = substancesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const searchNorm = parsed.data.search ? normalizeText(parsed.data.search) : undefined;
  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { search: searchNorm, page: parsed.data.page, limit: parsed.data.limit },
    { protectedWhenDegraded: false },
    async () => {
      const offset = (parsed.data.page - 1) * parsed.data.limit;
      const { useCache } = getCacheTtls(c.env);
      const catalog = await loadCatalog<SubstanceCatalogItem[]>(
        c.env.STORAGE,
        active.rev,
        'substances',
        useCache,
        getWaitUntil(c)
      );

      if (catalog) {
        const filtered = searchNorm ? catalog.filter((item) => item.norm.includes(searchNorm)) : catalog;
        const slice = filtered.slice(offset, offset + parsed.data.limit);
        return c.json({
          data: slice.map((item) => ({
            codeSubstance: item.codeSubstance,
            denomination: item.denomination,
            nature: item.nature,
            nbSpecialites: item.nbSpecialites,
          })),
          meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: filtered.length }),
        });
      }

      const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
      const params: Array<string | number> = [active.rev, active.rev];
      if (searchNorm) {
        where.push('denomination_norm LIKE ?');
        params.push(`%${searchNorm}%`);
      }
      const whereSql = where.join(' AND ');
      const countRow = await c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM (
          SELECT 1 FROM medicament_substances WHERE ${whereSql} GROUP BY code_substance, denomination, nature
        )`)
        .bind(...params)
        .first<{ total: number }>();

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
    }
  );
});

// === GET /v1/generiques (catalogue R2 en RAM, repli D1) ===
app.get('/v1/generiques', async (c) => {
  const parsed = generiquesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const searchNorm = parsed.data.search ? normalizeText(parsed.data.search) : undefined;
  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { search: searchNorm, page: parsed.data.page, limit: parsed.data.limit },
    { protectedWhenDegraded: false },
    async () => {
      const offset = (parsed.data.page - 1) * parsed.data.limit;
      const { useCache } = getCacheTtls(c.env);
      const catalog = await loadCatalog<GeneriqueGroupCatalogItem[]>(
        c.env.STORAGE,
        active.rev,
        'generiques',
        useCache,
        getWaitUntil(c)
      );

      if (catalog) {
        const filtered = searchNorm ? catalog.filter((item) => item.norm.includes(searchNorm)) : catalog;
        const slice = filtered.slice(offset, offset + parsed.data.limit);
        return c.json({
          data: slice.map((item) => ({
            groupeId: item.groupeId,
            libelleGroupe: item.libelleGroupe,
            nbSpecialites: item.nbSpecialites,
          })),
          meta: buildMeta(active.ctx, { page: parsed.data.page, limit: parsed.data.limit, total: filtered.length }),
        });
      }

      const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
      const params: Array<string | number> = [active.rev, active.rev];
      if (searchNorm) {
        where.push('groupe_libelle_norm LIKE ?');
        params.push(`%${searchNorm}%`);
      }
      const whereSql = where.join(' AND ');
      const countRow = await c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM (
          SELECT 1 FROM generiques WHERE ${whereSql} GROUP BY groupe_id, groupe_libelle
        )`)
        .bind(...params)
        .first<{ total: number }>();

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
    }
  );
});

// === GET /v1/generiques/:groupeId ===
app.get('/v1/generiques/:groupeId', async (c) => {
  const idCheck = groupeIdParamSchema.safeParse(c.req.param('groupeId'));
  if (!idCheck.success) {
    const e = errorResponse(null, 400, 'INVALID_ID', 'Identifiant de groupe générique invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(c, active.ctx, active.rev, {}, { protectedWhenDegraded: false }, async () => {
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
});

// === GET /v1/avis-has ===
app.get('/v1/avis-has', async (c) => {
  const parsed = avisHasQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const q = parsed.data;
  const canonical = {
    cis: q.cis,
    dossier: q.dossier,
    smr: q.smr ? normalizeText(q.smr) : undefined,
    asmr: q.asmr ? normalizeText(q.asmr) : undefined,
    page: q.page,
    limit: q.limit,
  };

  return withEdgeCache(c, active.ctx, active.rev, canonical, { protectedWhenDegraded: true }, async () => {
    const { items, total } = await queryAvisHas(c.env.DB, active.rev, q, {
      parserVersion: active.ctx.parserVersion,
      counts: active.ctx.counts,
    });
    return c.json({
      data: items,
      meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total }),
    });
  });
});

// === GET /v1/disponibilites (catalogue R2 en RAM, repli D1) ===
app.get('/v1/disponibilites', async (c) => {
  const parsed = disponibilitesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const q = parsed.data;
  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { statut: q.statut, cis: q.cis, page: q.page, limit: q.limit },
    { protectedWhenDegraded: false },
    async () => {
      const offset = (q.page - 1) * q.limit;
      const { useCache } = getCacheTtls(c.env);
      const catalog = await loadCatalog<DisponibiliteCatalogItem[]>(
        c.env.STORAGE,
        active.rev,
        'disponibilites',
        useCache,
        getWaitUntil(c)
      );

      if (catalog) {
        const filtered = catalog.filter(
          (item) => (!q.statut || item.codeStatut === q.statut) && (!q.cis || item.cis === q.cis)
        );
        return c.json({
          data: filtered.slice(offset, offset + q.limit),
          meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total: filtered.length }),
        });
      }

      const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
      const params: Array<string | number> = [active.rev, active.rev];
      if (q.statut) { where.push('code_statut = ?'); params.push(q.statut); }
      if (q.cis) { where.push('cis = ?'); params.push(q.cis); }

      const whereSql = where.join(' AND ');
      const countRow = await c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM disponibilites WHERE ${whereSql}`)
        .bind(...params)
        .first<{ total: number }>();

      const { results } = await c.env.DB
        .prepare(
          `SELECT cis, cip13, portee, code_statut, libelle_statut, date_debut,
                  date_maj, date_remise_dispo, url_ansm, orphan_cis
           FROM disponibilites WHERE ${whereSql}
           ORDER BY date_maj DESC, cis ASC, row_key ASC
           LIMIT ? OFFSET ?`
        )
        .bind(...params, q.limit, offset)
        .all<Record<string, unknown>>();

      return c.json({
        data: results.map(mapDispoRow),
        meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total: countRow?.total ?? 0 }),
      });
    }
  );
});

// === GET /v1/ruptures (catalogue R2 en RAM, repli D1) ===
app.get('/v1/ruptures', async (c) => {
  const pag = paginationQuerySchema.safeParse(c.req.query());
  if (!pag.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Pagination invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { page: pag.data.page, limit: pag.data.limit },
    { protectedWhenDegraded: false },
    async () => {
      const offset = (pag.data.page - 1) * pag.data.limit;
      const { useCache } = getCacheTtls(c.env);
      const catalog = await loadCatalog<DisponibiliteCatalogItem[]>(
        c.env.STORAGE,
        active.rev,
        'disponibilites',
        useCache,
        getWaitUntil(c)
      );

      if (catalog) {
        const filtered = catalog.filter((item) => item.codeStatut === '1');
        return c.json({
          data: filtered.slice(offset, offset + pag.data.limit),
          meta: buildMeta(active.ctx, { page: pag.data.page, limit: pag.data.limit, total: filtered.length }),
        });
      }

      const countRow = await c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM disponibilites WHERE code_statut = '1' AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)`)
        .bind(active.rev, active.rev)
        .first<{ total: number }>();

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
    }
  );
});

// === GET /v1/informations-importantes ===
app.get('/v1/informations-importantes', async (c) => {
  const parsed = infosImportantesQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const q = parsed.data;
  const todayIso = q.actives === true ? new Date().toISOString().slice(0, 10) : undefined;
  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { cis: q.cis, actives: q.actives, today: todayIso, page: q.page, limit: q.limit },
    { protectedWhenDegraded: true },
    async () => {
      const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
      const params: Array<string | number> = [active.rev, active.rev];
      const hasFilter = Boolean(q.cis || q.actives === true);
      if (q.cis) { where.push('cis = ?'); params.push(q.cis); }
      if (q.actives === true && todayIso) {
        where.push('(date_debut IS NULL OR date_debut <= ?) AND (date_fin IS NULL OR date_fin >= ?)');
        params.push(todayIso, todayIso);
      }

      const whereSql = where.join(' AND ');
      let total: number;
      if (!hasFilter && active.ctx.counts?.infos_importantes !== undefined) {
        total = active.ctx.counts.infos_importantes;
      } else {
        const countRow = await c.env.DB
          .prepare(`SELECT COUNT(*) AS total FROM infos_importantes WHERE ${whereSql}`)
          .bind(...params)
          .first<{ total: number }>();
        total = countRow?.total ?? 0;
      }

      const offset = (q.page - 1) * q.limit;
      if (offset >= total) {
        return c.json({ data: [], meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total }) });
      }
      const { results } = await c.env.DB
        .prepare(
          `SELECT cis, date_debut, date_fin, texte_brut, liens_json, orphan_cis
           FROM infos_importantes WHERE ${whereSql}
           ORDER BY date_debut DESC, cis ASC, row_key ASC
           LIMIT ? OFFSET ?`
        )
        .bind(...params, q.limit, offset)
        .all<Record<string, unknown>>();

      return c.json({
        data: results.map(mapInfoRow),
        meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total }),
      });
    }
  );
});

// === GET /v1/mitm ===
app.get('/v1/mitm', async (c) => {
  const parsed = mitmQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', 'Paramètres invalides.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const q = parsed.data;
  const atcUpper = q.atc ? q.atc.toUpperCase() : undefined;
  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { cis: q.cis, atc: atcUpper, page: q.page, limit: q.limit },
    { protectedWhenDegraded: true },
    async () => {
      const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
      const params: Array<string | number> = [active.rev, active.rev];
      const hasFilter = Boolean(q.cis || atcUpper);
      if (q.cis) { where.push('cis = ?'); params.push(q.cis); }
      if (atcUpper) {
        where.push('code_atc COLLATE NOCASE >= ? AND code_atc COLLATE NOCASE < ?');
        params.push(atcUpper, prefixUpperBound(atcUpper));
      }

      const whereSql = where.join(' AND ');
      let total: number;
      if (!hasFilter && active.ctx.counts?.mitm !== undefined) {
        total = active.ctx.counts.mitm;
      } else {
        const countRow = await c.env.DB
          .prepare(`SELECT COUNT(*) AS total FROM mitm WHERE ${whereSql}`)
          .bind(...params)
          .first<{ total: number }>();
        total = countRow?.total ?? 0;
      }

      const offset = (q.page - 1) * q.limit;
      if (offset >= total) {
        return c.json({ data: [], meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total }) });
      }
      const { results } = await c.env.DB
        .prepare(
          `SELECT cis, code_atc, denomination, titulaire, exploitant, date_publication, url_bdpm, orphan_cis
           FROM mitm WHERE ${whereSql}
           ORDER BY cis ASC LIMIT ? OFFSET ?`
        )
        .bind(...params, q.limit, offset)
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
        meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total }),
      });
    }
  );
});

// === GET /v1/changements?since= ===
app.get('/v1/changements', async (c) => {
  const parsed = changementsQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_PARAMS', parsed.error.issues[0]?.message ?? 'Paramètre since invalide.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const q = parsed.data;
  const sinceNormalized = q.since
    ? (/^\d+$/.test(q.since) ? q.since : new Date(q.since).toISOString())
    : undefined;

  return withEdgeCache(
    c,
    active.ctx,
    active.rev,
    { since: sinceNormalized, page: q.page, limit: q.limit },
    { protectedWhenDegraded: true },
    async () => {
      const where = ['rev <= ?'];
      const params: Array<string | number> = [active.rev];
      if (sinceNormalized) {
        if (/^\d+$/.test(sinceNormalized)) {
          where.push('rev >= ?');
          params.push(Number(sinceNormalized));
        } else {
          where.push('date_detection >= ?');
          params.push(sinceNormalized);
        }
      }
      const whereSql = where.join(' AND ');
      const countRow = await c.env.DB
        .prepare(`SELECT COUNT(*) AS total FROM changes WHERE ${whereSql}`)
        .bind(...params)
        .first<{ total: number }>();

      const offset = (q.page - 1) * q.limit;
      const { results } = await c.env.DB
        .prepare(
          `SELECT id, rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json
           FROM changes WHERE ${whereSql}
           ORDER BY id DESC LIMIT ? OFFSET ?`
        )
        .bind(...params, q.limit, offset)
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
        meta: buildMeta(active.ctx, { page: q.page, limit: q.limit, total: countRow?.total ?? 0 }),
      });
    }
  );
});

// === GET /v1/export?format=json|csv|sqlite (streaming depuis R2) ===
app.get('/v1/export', async (c) => {
  const parsed = exportQuerySchema.safeParse(c.req.query());
  if (!parsed.success) {
    const e = errorResponse(null, 400, 'INVALID_FORMAT', 'Format autorisé : json, csv ou sqlite.');
    return c.json(e.body, e.status);
  }
  const active = await requireActiveRev(c);
  if ('error' in active) return c.json(active.error.body, active.error.status);

  const artifact = active.ctx.exports.find((exp) => exp.format === parsed.data.format);
  if (!artifact) {
    const e = errorResponse(active.ctx, 404, 'EXPORT_NOT_FOUND', `Export ${parsed.data.format} non disponible pour la révision ${active.rev}.`);
    return c.json(e.body, e.status);
  }

  const etag = `"${artifact.sha256}"`;
  const ifNoneMatch = c.req.header('if-none-match');
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === '*')) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'public, max-age=3600, s-maxage=86400',
        'X-OpenBDPM-Version': String(active.rev),
      },
    });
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
      ETag: etag,
      'X-OpenBDPM-Version': String(active.rev),
      'X-OpenBDPM-Source': 'https://base-donnees-publique.medicaments.gouv.fr/',
      'Cache-Control': 'public, max-age=3600, s-maxage=86400',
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
