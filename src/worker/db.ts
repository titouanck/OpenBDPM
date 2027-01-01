import { API_VERSION, ATTRIBUTION_INFO, DEGRADED_AFTER_MS, SYNC_INTERVAL_MINUTES } from '../shared/constants.js';
import {
  areDosagesCompatible,
  dosageIndexToken,
  equivalentQuantityTokens,
  extractDosages,
} from '../shared/dosage.js';
import { damerauLevenshtein, normalizeText, tokenize } from '../shared/normalize.js';
import type { ApiMeta, ExportArtifact, MedicamentDetail } from '../shared/types.js';

export interface ActiveContext {
  readonly activeRev: number | null;
  readonly previousRev: number | null;
  readonly parserVersion: string | null;
  readonly guardMode: 'normal' | 'degraded_readonly';
  readonly guardReason: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastAttemptStatus: string | null;
  readonly lastAttemptError: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastPublishedAt: string | null;
  readonly officialDates: Record<string, string | null>;
  readonly counts: Record<string, number> | null;
  readonly exports: ExportArtifact[];
  readonly manifestJson: string | null;
  readonly anomaliesJson: string | null;
}

const ACTIVE_PREDICATE = 'valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)';

let cachedCtx: { value: ActiveContext; expiresAt: number } | null = null;

export function clearActiveContextCache(): void {
  cachedCtx = null;
}

export function isParserV11(parserVersion: string | null): boolean {
  if (!parserVersion) return false;
  const parts = parserVersion.split('.').map((p) => Number.parseInt(p, 10));
  const maj = parts[0] ?? 0;
  const min = parts[1] ?? 0;
  return maj > 1 || (maj === 1 && min >= 1);
}

/**
 * Calcule la borne supérieure exclusive d'un préfixe normalisé (ASCII [a-z0-9])
 * afin d'utiliser un range scan B-tree sur la clé primaire `search_tokens(token, cis, ...)`.
 */
export function prefixUpperBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

function pushTokenLookupClause(
  where: string[],
  params: Array<string | number>,
  token: string,
  rev: number,
  substanceOnly: boolean,
  v11: boolean
): void {
  if (/^\d+$/.test(token)) {
    if (v11) {
      const kindSql = substanceOnly ? ' AND kind IN (2, 3)' : ' AND kind IN (1, 2, 3)';
      where.push(
        `m.cis IN (SELECT cis FROM search_tokens WHERE token = ?${kindSql} AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?))`
      );
      params.push(`=n:${token}`, rev, rev);
    }
    // Sans unité, conserver le nombre entier. Ne pas faire correspondre
    // « 100 » à « 1000 » ni « 5 » à la partie décimale de « 0,5 ».
    const column = substanceOnly ? 's.denomination' : 'm.denomination';
    const numeric = `((' ' || ${column} || '  ') GLOB ? OR (' ' || ${column} || '  ') GLOB ?)`;
    params.push(`*[^0-9.,]${token}[^0-9.,]*`, `*[^0-9.,]${token}[.,][^0-9]*`);
    if (substanceOnly) {
      where.push(`EXISTS (SELECT 1 FROM medicament_substances s WHERE s.cis = m.cis AND ${numeric} AND s.valid_from_rev <= ? AND (s.valid_to_rev IS NULL OR s.valid_to_rev > ?))`);
      params.push(rev, rev);
    } else {
      where.push(numeric);
    }
  } else if (token.length >= (v11 ? 2 : 3)) {
    const upper = prefixUpperBound(token);
    const kindSql = substanceOnly ? ' AND kind IN (2, 3)' : '';
    where.push(
      `m.cis IN (SELECT cis FROM search_tokens WHERE token >= ? AND token < ?${kindSql} AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?))`
    );
    params.push(token, upper, rev, rev);
  } else if (substanceOnly) {
    where.push(
      `EXISTS (SELECT 1 FROM medicament_substances s WHERE s.cis = m.cis AND s.denomination_norm LIKE ? AND s.valid_from_rev <= ? AND (s.valid_to_rev IS NULL OR s.valid_to_rev > ?))`
    );
    params.push(`%${token}%`, rev, rev);
  } else {
    where.push(
      `(m.denomination_norm LIKE ? OR EXISTS (SELECT 1 FROM medicament_substances s WHERE s.cis = m.cis AND s.denomination_norm LIKE ? AND s.valid_from_rev <= ? AND (s.valid_to_rev IS NULL OR s.valid_to_rev > ?)))`
    );
    params.push(`%${token}%`, `%${token}%`, rev, rev);
  }
}

export async function loadActiveContext(db: D1Database): Promise<ActiveContext> {
  // Un seul instantané pour le pointeur, les dates, les exports et le coupe-circuit.
  const stateRow = await db.prepare(`
    SELECT p.active_rev, p.previous_rev, s.last_attempt_at, s.last_attempt_status,
           s.last_attempt_error, s.last_success_at, s.last_published_at,
           r.parser_version, r.manifest_json, r.source_dates_json, r.counts_json, r.exports_json, r.anomalies_json,
           g.mode AS guard_mode, g.reason AS guard_reason
    FROM active_pointer p
    JOIN sync_state s ON s.id = p.id
    LEFT JOIN releases r ON r.rev = p.active_rev
    LEFT JOIN service_guard g ON g.id = p.id
    WHERE p.id = 1
  `).first<{
    active_rev: number | null;
    previous_rev: number | null;
    last_attempt_at: string | null;
    last_attempt_status: string | null;
    last_attempt_error: string | null;
    last_success_at: string | null;
    last_published_at: string | null;
    parser_version: string | null;
    manifest_json: string | null;
    source_dates_json: string | null;
    counts_json: string | null;
    exports_json: string | null;
    anomalies_json: string | null;
    guard_mode: string | null;
    guard_reason: string | null;
  }>();
  const activeRev = stateRow?.active_rev ?? null;
  const previousRev = stateRow?.previous_rev ?? null;

  let officialDates: Record<string, string | null> = {};
  let counts: Record<string, number> | null = null;
  let exportsList: ExportArtifact[] = [];
  let manifestJson: string | null = null;

  if (stateRow?.manifest_json) {
    manifestJson = stateRow.manifest_json;
    officialDates = JSON.parse(stateRow.source_dates_json ?? '{}');
    counts = JSON.parse(stateRow.counts_json ?? 'null');
    exportsList = JSON.parse(stateRow.exports_json ?? '[]');
  }

  return {
    activeRev,
    previousRev,
    parserVersion: stateRow?.parser_version ?? null,
    guardMode: stateRow?.guard_mode === 'degraded_readonly' ? 'degraded_readonly' : 'normal',
    guardReason: stateRow?.guard_reason ?? null,
    lastAttemptAt: stateRow?.last_attempt_at ?? null,
    lastAttemptStatus: stateRow?.last_attempt_status ?? null,
    lastAttemptError: stateRow?.last_attempt_error ?? null,
    lastSuccessAt: stateRow?.last_success_at ?? null,
    lastPublishedAt: stateRow?.last_published_at ?? null,
    officialDates,
    counts,
    exports: exportsList,
    manifestJson,
    anomaliesJson: stateRow?.anomalies_json ?? null,
  };
}

export async function loadCachedActiveContext(db: D1Database, ttlMs: number = 30_000): Promise<ActiveContext> {
  if (ttlMs <= 0) {
    return loadActiveContext(db);
  }
  const now = Date.now();
  if (cachedCtx && now < cachedCtx.expiresAt) {
    return cachedCtx.value;
  }
  const value = await loadActiveContext(db);
  cachedCtx = { value, expiresAt: now + ttlMs };
  return value;
}

export function buildMeta(
  ctx: ActiveContext,
  pagination?: { page: number; limit: number; total: number }
): ApiMeta {
  return {
    version: ctx.activeRev,
    apiVersion: API_VERSION,
    ...(pagination
      ? {
          pagination: {
            page: pagination.page,
            limit: pagination.limit,
            total: pagination.total,
            totalPages: Math.max(1, Math.ceil(pagination.total / pagination.limit)),
          },
        }
      : {}),
    dates: {
      dernierControleReussi: ctx.lastSuccessAt,
      dernierChangementPublie: ctx.lastPublishedAt,
      datesOfficielles: ctx.officialDates,
    },
    attribution: {
      source: ATTRIBUTION_INFO.source,
      url: ATTRIBUTION_INFO.url,
      licence: ATTRIBUTION_INFO.licence,
      licenceUrl: ATTRIBUTION_INFO.licenceUrl,
      avertissement: ATTRIBUTION_INFO.avertissement,
    },
  };
}

export function computeServiceStatus(ctx: ActiveContext, nowMs: number = Date.now()) {
  if (ctx.activeRev === null) {
    return {
      etat: 'indisponible' as const,
      versionActive: null,
      versionPrecedente: null,
      derniereTentative: ctx.lastAttemptAt,
      statutDerniereTentative: ctx.lastAttemptStatus,
      dernierControleReussi: ctx.lastSuccessAt,
      dernierChangementPublie: ctx.lastPublishedAt,
      retardSecondes: null,
      cyclesManquesEstimes: null,
      message: 'Aucune révision valide n’est encore publiée.',
      datesOfficielles: ctx.officialDates,
      volumetrie: ctx.counts,
    };
  }

  const lastOkMs = ctx.lastSuccessAt ? Date.parse(ctx.lastSuccessAt) : NaN;
  const lagMs = Number.isFinite(lastOkMs) ? Math.max(0, nowMs - lastOkMs) : null;
  const lagSeconds = lagMs !== null ? Math.floor(lagMs / 1000) : null;
  const missedCycles =
    lagMs !== null ? Math.floor(lagMs / (SYNC_INTERVAL_MINUTES * 60 * 1000)) : null;

  const isDegraded =
    lagMs === null ||
    lagMs > DEGRADED_AFTER_MS ||
    ctx.lastAttemptStatus === 'failed';

  return {
    etat: isDegraded ? ('degrade' as const) : ('ok' as const),
    versionActive: ctx.activeRev,
    versionPrecedente: ctx.previousRev,
    derniereTentative: ctx.lastAttemptAt,
    statutDerniereTentative: ctx.lastAttemptStatus,
    dernierControleReussi: ctx.lastSuccessAt,
    dernierChangementPublie: ctx.lastPublishedAt,
    retardSecondes: lagSeconds,
    cyclesManquesEstimes: missedCycles,
    protectionActive: ctx.guardMode === 'degraded_readonly',
    message: isDegraded
      ? lagMs !== null && lagMs > DEGRADED_AFTER_MS
        ? 'État dégradé : au moins deux cycles horaires de vérification ont été manqués. La dernière version valide reste servie.'
        : 'État dégradé : la dernière tentative de synchronisation a échoué. La dernière version valide reste servie.'
      : 'Service opérationnel. Données à jour selon le dernier contrôle réussi.',
    datesOfficielles: ctx.officialDates,
    volumetrie: ctx.counts,
  };
}

export interface SyncReliability30d {
  fenetreJours: number;
  cyclesReussis: number;
  cyclesEchoues: number;
  cyclesEnPause: number;
  tauxReussitePct: number | null;
}

export async function loadSyncReliability30d(db: D1Database, nowMs: number = Date.now()): Promise<SyncReliability30d> {
  const sinceIso = new Date(nowMs - 30 * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT status, COUNT(*) AS n
       FROM sync_runs
       WHERE started_at >= ?
       GROUP BY status`
    )
    .bind(sinceIso)
    .all<{ status: string; n: number }>();

  let cyclesReussis = 0;
  let cyclesEchoues = 0;
  let cyclesEnPause = 0;
  for (const row of results) {
    const count = Number(row.n ?? 0);
    if (row.status === 'completed' || row.status === 'no_change') cyclesReussis += count;
    else if (row.status === 'failed') cyclesEchoues += count;
    else if (row.status === 'paused_budget' || row.status === 'paused_timeout') cyclesEnPause += count;
  }
  const total = cyclesReussis + cyclesEchoues;
  const tauxReussitePct = total > 0 ? Math.round((cyclesReussis / total) * 10000) / 100 : null;
  return {
    fenetreJours: 30,
    cyclesReussis,
    cyclesEchoues,
    cyclesEnPause,
    tauxReussitePct,
  };
}

export interface UptimeStats30d {
  fenetreJours: number;
  controlesTotal: number;
  controlesReussis: number;
  disponibilitePct: number | null;
  latenceMoyenneMs: number | null;
  dernierControle: string | null;
}

export async function loadUptimeStats30d(db: D1Database, nowMs: number = Date.now()): Promise<UptimeStats30d> {
  const sinceIso = new Date(nowMs - 30 * 86_400_000).toISOString();
  try {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok_count,
                AVG(latency_ms) AS avg_latency_ms,
                MAX(checked_at) AS last_checked_at
         FROM uptime_checks
         WHERE checked_at >= ?`
      )
      .bind(sinceIso)
      .first<{
        total: number | null;
        ok_count: number | null;
        avg_latency_ms: number | null;
        last_checked_at: string | null;
      }>();

    const controlesTotal = Number(row?.total ?? 0);
    const controlesReussis = Number(row?.ok_count ?? 0);
    const disponibilitePct =
      controlesTotal > 0 ? Math.round((controlesReussis / controlesTotal) * 10000) / 100 : null;
    const latenceMoyenneMs =
      controlesTotal > 0 && row?.avg_latency_ms !== null && row?.avg_latency_ms !== undefined
        ? Math.round(Number(row.avg_latency_ms))
        : null;

    return {
      fenetreJours: 30,
      controlesTotal,
      controlesReussis,
      disponibilitePct,
      latenceMoyenneMs,
      dernierControle: row?.last_checked_at ?? null,
    };
  } catch {
    return {
      fenetreJours: 30,
      controlesTotal: 0,
      controlesReussis: 0,
      disponibilitePct: null,
      latenceMoyenneMs: null,
      dernierControle: null,
    };
  }
}

export function buildQualiteReport(
  ctx: ActiveContext,
  fiabiliteSynchro30j?: SyncReliability30d,
  disponibilite30j?: UptimeStats30d
) {
  type RawSource = {
    sourceId?: string;
    filename?: string;
    encoding?: string;
    officialDate?: string | null;
    readLines?: number;
    parsedRows?: number;
    emptyLines?: number;
    duplicateLines?: number;
    rejectedLines?: number;
  };
  type RawAnomaly = {
    severity?: 'documented' | 'warning' | 'blocking';
    sourceId?: string;
    code?: string;
    count?: number;
    message?: string;
  };

  let rawSources: RawSource[] = [];
  if (ctx.manifestJson) {
    try {
      const m = JSON.parse(ctx.manifestJson) as { sources?: RawSource[] };
      rawSources = m.sources ?? [];
    } catch {
      rawSources = [];
    }
  }

  let rawAnomalies: RawAnomaly[] = [];
  if (ctx.anomaliesJson) {
    try {
      const parsed = JSON.parse(ctx.anomaliesJson) as RawAnomaly[];
      if (Array.isArray(parsed)) rawAnomalies = parsed;
    } catch {
      rawAnomalies = [];
    }
  }

  const fichiers = rawSources.map((s) => ({
    sourceId: String(s.sourceId ?? ''),
    fichier: String(s.filename ?? ''),
    encodage: String(s.encoding ?? 'utf-8'),
    dateOfficielle: s.officialDate ?? null,
    lignesLues: Number(s.readLines ?? 0),
    lignesPubliees: Number(s.parsedRows ?? 0),
    lignesVides: Number(s.emptyLines ?? 0),
    doublonsDedupliques: Number(s.duplicateLines ?? 0),
    lignesRejetees: Number(s.rejectedLines ?? 0),
  }));

  const anomalies = rawAnomalies.map((a) => ({
    severite: (a.severity === 'warning' || a.severity === 'blocking' ? a.severity : 'documented') as 'documented' | 'warning' | 'blocking',
    sourceId: String(a.sourceId ?? ''),
    code: String(a.code ?? ''),
    compteur: typeof a.count === 'number' ? a.count : null,
    message: String(a.message ?? ''),
  }));

  const lignesLues = fichiers.reduce((acc, f) => acc + f.lignesLues, 0);
  const lignesPubliees = fichiers.reduce((acc, f) => acc + f.lignesPubliees, 0);
  const lignesVides = fichiers.reduce((acc, f) => acc + f.lignesVides, 0);
  const doublonsDedupliques = fichiers.reduce((acc, f) => acc + f.doublonsDedupliques, 0);
  const lignesRejetees = fichiers.reduce((acc, f) => acc + f.lignesRejetees, 0);
  const anomaliesDocumentees = anomalies.filter((a) => a.severite === 'documented').length;
  const avertissements = anomalies.filter((a) => a.severite === 'warning' || a.severite === 'blocking').length;

  return {
    version: ctx.activeRev,
    parserVersion: ctx.parserVersion,
    statutValidation: avertissements > 0 ? ('avertissement' as const) : ('ok' as const),
    resume: {
      nbFichiersSources: fichiers.length,
      lignesLues,
      lignesPubliees,
      lignesVides,
      doublonsDedupliques,
      lignesRejetees,
      anomaliesDocumentees,
      avertissements,
    },
    fichiers,
    anomalies,
    volumetrie: ctx.counts,
    ...(fiabiliteSynchro30j ? { fiabiliteSynchro30j } : {}),
    ...(disponibilite30j ? { disponibilite30j } : {}),
  };
}

export interface MedicamentSearchFilters {
  search?: string;
  cis?: string;
  substance?: string;
  forme?: string;
  voie?: string;
  remboursement?: boolean;
  commercialisation?: boolean;
  generique?: boolean;
  rupture?: boolean;
  mitm?: boolean;
  fields?: string;
  include?: string;
  sort?: 'pertinence' | 'denomination' | '-denomination' | 'cis' | '-cis';
  page: number;
  limit: number;
}

function projectFields(item: Record<string, unknown>, fieldsParam?: string): Record<string, unknown> {
  if (!fieldsParam) return item;
  const wanted = fieldsParam.split(',').map((f) => f.trim()).filter(Boolean);
  const out: Record<string, unknown> = {};
  for (const key of wanted) {
    if (key in item) out[key] = item[key];
  }
  return out;
}

async function resolveFuzzyTerms(
  db: D1Database,
  rev: number,
  tokens: string[]
): Promise<string[]> {
  const expanded = new Set<string>();
  let changed = false;
  for (const tok of tokens) {
    if (tok.length < 4 || /^\d+$/.test(tok)) {
      expanded.add(tok);
      continue;
    }
    const prefix2 = tok.slice(0, 2);
    const { results } = await db
      .prepare(
        `SELECT term FROM search_terms
         WHERE prefix2 = ? AND ${ACTIVE_PREDICATE}
         ORDER BY term ASC LIMIT 300`
      )
      .bind(prefix2, rev, rev)
      .all<{ term: string }>();

    const maxDist = tok.length >= 7 ? 2 : 1;
    let bestTerm: string | null = null;
    let bestDist = maxDist + 1;
    for (const row of results) {
      if (row.term.startsWith(tok)) {
        bestTerm = null;
        break;
      }
      if (Math.abs(row.term.length - tok.length) > maxDist) continue;
      const dist = damerauLevenshtein(tok, row.term);
      if (dist > 0 && dist < bestDist) {
        bestDist = dist;
        bestTerm = row.term;
      }
    }
    if (bestTerm) changed = true;
    expanded.add(bestTerm ?? tok);
  }
  return changed ? Array.from(expanded) : [];
}

export interface SearchMedicamentsOptions {
  parserVersion?: string | null;
  counts?: Record<string, number> | null;
  formesCatalog?: readonly string[] | null;
}

export async function searchMedicaments(
  db: D1Database,
  rev: number,
  filters: MedicamentSearchFilters,
  opts?: SearchMedicamentsOptions
): Promise<{ items: Record<string, unknown>[]; total: number }> {
  const v11 = isParserV11(opts?.parserVersion ?? null);
  const where: string[] = [`m.valid_from_rev <= ?`, `(m.valid_to_rev IS NULL OR m.valid_to_rev > ?)`];
  const params: Array<string | number> = [rev, rev];

  // 1. Liste explicite de CIS (?cis=60234100,61266250)
  if (filters.cis) {
    const cisList = Array.from(new Set(filters.cis.split(',').map((c) => c.trim()).filter(Boolean)));
    where.push('m.cis IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(cisList));
  }

  // 2. Recherche par identifiant exact (jamais corrigé) ou texte
  const rawSearch = filters.search?.trim() ?? '';
  const { text, dosages } = extractDosages(rawSearch);
  const tokens = [...new Set(tokenize(text))];
  const identifier = /^\d{4,15}$/.test(rawSearch);
  let searchNorm = '';
  let rankExpr = 'm.denomination_norm ASC, m.cis ASC';

  if (rawSearch) {
    if (identifier) {
      // Identifiant exact uniquement : CIS, CIP7 ou CIP13 (aucune correction floue !)
      if (rawSearch.length === 13) {
        where.push(
          `EXISTS (SELECT 1 FROM presentations p WHERE p.cis = m.cis AND p.cip13 = ? AND p.valid_from_rev <= ? AND (p.valid_to_rev IS NULL OR p.valid_to_rev > ?))`
        );
        params.push(rawSearch, rev, rev);
      } else if (rawSearch.length === 7) {
        where.push(
          `EXISTS (SELECT 1 FROM presentations p WHERE p.cis = m.cis AND p.cip7 = ? AND p.valid_from_rev <= ? AND (p.valid_to_rev IS NULL OR p.valid_to_rev > ?))`
        );
        params.push(rawSearch, rev, rev);
      } else {
        where.push(`m.cis = ?`);
        params.push(rawSearch);
      }
    } else {
      searchNorm = normalizeText(rawSearch);
      if (dosages.length) {
        if (v11) {
          for (const dose of dosages) {
            where.push(
              `m.cis IN (SELECT cis FROM search_tokens WHERE token = ? AND kind = 4 AND valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?))`
            );
            params.push(dosageIndexToken(dose), rev, rev);
          }
        } else {
          const variants = [...new Set(equivalentQuantityTokens(dosages[0]!).map(normalizeText))];
          where.push('(' + variants.map(() => 'm.denomination_norm LIKE ?').join(' OR ') + ')');
          params.push(...variants.map(v => `%${v}%`));
        }
      }

      // Ordre de pertinence : nom exact -> préfixe -> contenu
      rankExpr = `CASE
        WHEN m.denomination_norm = ? THEN 1
        WHEN m.denomination_norm LIKE ? THEN 2
        WHEN EXISTS (SELECT 1 FROM medicament_substances s WHERE s.cis = m.cis AND s.denomination_norm = ? AND s.valid_from_rev <= ? AND (s.valid_to_rev IS NULL OR s.valid_to_rev > ?)) THEN 3
        ELSE 4
      END ASC, m.denomination_norm ASC, m.cis ASC`;
    }
  }

  // 3. Filtres métier cumulables
  if (filters.substance) {
    const subTokens = tokenize(filters.substance);
    if (subTokens.length > 0) {
      for (const st of subTokens) {
        pushTokenLookupClause(where, params, st, rev, true, v11);
      }
    } else {
      const subNorm = normalizeText(filters.substance);
      where.push(
        `EXISTS (SELECT 1 FROM medicament_substances s WHERE s.cis = m.cis AND s.denomination_norm LIKE ? AND s.valid_from_rev <= ? AND (s.valid_to_rev IS NULL OR s.valid_to_rev > ?))`
      );
      params.push(`%${subNorm}%`, rev, rev);
    }
  }
  if (filters.forme) {
    const formeNorm = normalizeText(filters.forme);
    if (v11 && opts?.formesCatalog) {
      const matched = opts.formesCatalog.filter((f) => f.includes(formeNorm));
      if (matched.length === 0) return { items: [], total: 0 };
      where.push('m.forme_norm IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(matched));
    } else {
      where.push(`m.forme_norm LIKE ?`);
      params.push(`%${formeNorm}%`);
    }
  }
  if (filters.voie) {
    const vNorm = normalizeText(filters.voie);
    where.push(
      `EXISTS (SELECT 1 FROM medicament_voies v WHERE v.cis = m.cis AND v.voie_norm = ? AND v.valid_from_rev <= ? AND (v.valid_to_rev IS NULL OR v.valid_to_rev > ?))`
    );
    params.push(vNorm, rev, rev);
  }

  // Les filtres portant sur une présentation (remboursement, commercialisation)
  // doivent être satisfaits par la MÊME présentation.
  if (filters.remboursement !== undefined || filters.commercialisation !== undefined) {
    if (v11) {
      let mask = 0;
      if (filters.remboursement !== undefined && filters.commercialisation !== undefined) {
        mask = filters.remboursement
          ? (filters.commercialisation ? 8 : 4)
          : (filters.commercialisation ? 2 : 1);
      } else if (filters.remboursement !== undefined) {
        mask = filters.remboursement ? 12 : 3;
      } else {
        mask = filters.commercialisation ? 10 : 5;
      }
      where.push(`(m.pres_flags & ${mask}) != 0`);
    } else {
      const presConds: string[] = [
        `p.cis = m.cis`,
        `p.valid_from_rev <= ?`,
        `(p.valid_to_rev IS NULL OR p.valid_to_rev > ?)`,
      ];
      params.push(rev, rev);
      if (filters.remboursement !== undefined) {
        presConds.push(`p.remboursee = ?`);
        params.push(filters.remboursement ? 1 : 0);
      }
      if (filters.commercialisation !== undefined) {
        presConds.push(`p.commercialisee = ?`);
        params.push(filters.commercialisation ? 1 : 0);
      }
      where.push(`EXISTS (SELECT 1 FROM presentations p WHERE ${presConds.join(' AND ')})`);
    }
  }

  if (filters.generique !== undefined) {
    where.push(`m.has_generique = ${filters.generique ? 1 : 0}`);
  }
  if (filters.rupture !== undefined) {
    where.push(`m.has_rupture = ${filters.rupture ? 1 : 0}`);
  }
  if (filters.mitm !== undefined) {
    where.push(`m.is_mitm = ${filters.mitm ? 1 : 0}`);
  }

  const hasAnyFilter = Boolean(
    rawSearch ||
    filters.cis ||
    filters.substance ||
    filters.forme ||
    filters.voie ||
    filters.remboursement !== undefined ||
    filters.commercialisation !== undefined ||
    filters.generique !== undefined ||
    filters.rupture !== undefined ||
    filters.mitm !== undefined
  );

  // Les filtres communs (dont la liste CIS) restent identiques après correction.
  const runSearchQuery = async (words: string[]) => {
    const clauses = [...where];
    const queryParams = [...params];
    for (const word of words) pushTokenLookupClause(clauses, queryParams, word, rev, false, v11);
    const whereSql = clauses.join(' AND ');
    let orderSql = 'm.denomination_norm ASC, m.cis ASC';
    const orderParams: Array<string | number> = [];
    if (filters.sort === 'denomination') orderSql = 'm.denomination_norm ASC, m.cis ASC';
    else if (filters.sort === '-denomination') orderSql = 'm.denomination_norm DESC, m.cis ASC';
    else if (filters.sort === 'cis') orderSql = 'm.cis ASC';
    else if (filters.sort === '-cis') orderSql = 'm.cis DESC';
    else if (!identifier && searchNorm) {
      orderSql = rankExpr;
      orderParams.push(searchNorm, `${searchNorm}%`, searchNorm, rev, rev);
    }

    const offset = (filters.page - 1) * filters.limit;
    type SummaryRow = { cis: string; summary_json: string };
    if (dosages.length) {
      // Vérifier les unités et références AVANT de compter et paginer.
      // Seuls le CIS et le libellé transitent pour les candidats hors page.
      const candidates = await db.prepare(
        `SELECT m.cis, m.denomination FROM medicament_fiches m
         WHERE ${whereSql} ORDER BY ${orderSql}`
      ).bind(...queryParams, ...orderParams).all<{ cis: string; denomination: string }>();
      const matches = candidates.results.filter(row => {
        const parsed = extractDosages(row.denomination).dosages;
        return dosages.every((dose, i) => parsed[i] && areDosagesCompatible(dose, parsed[i]));
      });
      const ids = matches.slice(offset, offset + filters.limit).map(row => row.cis);
      if (!ids.length) return { total: matches.length, results: [] };
      const page = await db.prepare(
        `SELECT m.cis, m.summary_json FROM json_each(?) j
         JOIN medicament_fiches m ON m.cis = j.value
         WHERE ${ACTIVE_PREDICATE} ORDER BY j.key`
      ).bind(JSON.stringify(ids), rev, rev).all<SummaryRow>();
      return { total: matches.length, results: page.results };
    }

    let total: number;
    if (!hasAnyFilter && opts?.counts?.specialites !== undefined) {
      total = opts.counts.specialites;
    } else {
      const countRow = await db.prepare(
        `SELECT COUNT(*) AS total FROM medicament_fiches m WHERE ${whereSql}`
      ).bind(...queryParams).first<{ total: number }>();
      total = countRow?.total ?? 0;
    }
    if (offset >= total) return { total, results: [] };
    const { results } = await db.prepare(
      `SELECT m.cis, m.summary_json FROM medicament_fiches m
       WHERE ${whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`
    ).bind(...queryParams, ...orderParams, filters.limit, offset).all<SummaryRow>();
    return { total, results };
  };

  let page = await runSearchQuery(identifier ? [] : tokens);
  if (!page.total && !identifier && !dosages.length && tokens.length) {
    const corrected = await resolveFuzzyTerms(db, rev, tokens);
    if (corrected.length) page = await runSearchQuery(corrected);
  }
  const { total, results } = page;

  const includes = new Set((filters.include ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const items = results.map(row => projectFields(JSON.parse(row.summary_json), filters.fields));
  if (includes.size && results.length) {
    const ids = results.map(row => row.cis);
    const relations = {
      presentations: selectPresentations,
      avisHas: selectAvisHas,
      disponibilites: selectDisponibilites,
      informationsImportantes: selectInfos,
      generiques: selectGeneriques,
    };
    for (const [name, select] of Object.entries(relations)) {
      if (!includes.has(name)) continue;
      const grouped = new Map<string, unknown[]>(ids.map(id => [id, []]));
      for (const row of await select(db, rev, ids)) grouped.get(row.cis)?.push(row);
      results.forEach((row, i) => { items[i]![name] = grouped.get(row.cis); });
    }
  }
  return { items, total };
}

export async function getPresentationsByCis(db: D1Database, rev: number, cis: string) {
  return selectPresentations(db, rev, [cis]);
}

async function selectPresentations(db: D1Database, rev: number, ids: string[]) {
  const { results } = await db
    .prepare(
      `SELECT cip13, cip7, cis, libelle, statut_administratif, etat_commercialisation,
              date_declaration, agrement_collectivites, taux_remboursement_raw,
              taux_remboursement_json, prix_ht, prix_public, honoraires,
              indications_remboursement, orphan_cis
       FROM presentations
       WHERE cis IN (SELECT value FROM json_each(?)) AND ${ACTIVE_PREDICATE}
       ORDER BY cip13 ASC`
    )
    .bind(JSON.stringify(ids), rev, rev)
    .all<Record<string, unknown>>();

  return results.map(mapPresentationRow);
}

export function mapPresentationRow(r: Record<string, unknown>) {
  return {
    cis: String(r.cis),
    cip7: String(r.cip7),
    cip13: String(r.cip13),
    libelle: String(r.libelle),
    statutAdministratif: String(r.statut_administratif),
    etatCommercialisation: String(r.etat_commercialisation),
    dateDeclarationCommercialisation: (r.date_declaration as string | null) ?? null,
    agrementCollectivites: String(r.agrement_collectivites),
    tauxRemboursementBrut: (r.taux_remboursement_raw as string | null) ?? null,
    tauxRemboursement: JSON.parse(String(r.taux_remboursement_json || '[]')) as string[],
    prixMedicamentEuro: (r.prix_ht as string | null) ?? null,
    prixPublicEuro: (r.prix_public as string | null) ?? null,
    honorairesDispensationEuro: (r.honoraires as string | null) ?? null,
    indicationsRemboursement: (r.indications_remboursement as string | null) ?? null,
    cisOrphelin: Number(r.orphan_cis) === 1,
  };
}

export async function getAvisHasByCis(db: D1Database, rev: number, cis: string) {
  return selectAvisHas(db, rev, [cis]);
}

async function selectAvisHas(db: D1Database, rev: number, ids: string[]) {
  const { results } = await db
    .prepare(
      `SELECT cis, code_dossier_has, smr_json, asmr_json, liens_ct_json, last_date_avis, orphan_cis
       FROM avis_has
       WHERE cis IN (SELECT value FROM json_each(?)) AND ${ACTIVE_PREDICATE}
       ORDER BY last_date_avis DESC, code_dossier_has ASC`
    )
    .bind(JSON.stringify(ids), rev, rev)
    .all<Record<string, unknown>>();

  return results.map(mapAvisHasRow);
}

export function mapAvisHasRow(r: Record<string, unknown>) {
  return {
    cis: String(r.cis),
    codeDossierHas: String(r.code_dossier_has),
    derniereDateAvis: (r.last_date_avis as string | null) ?? null,
    smr: JSON.parse(String(r.smr_json || '[]')) as unknown[],
    asmr: JSON.parse(String(r.asmr_json || '[]')) as unknown[],
    liensCt: JSON.parse(String(r.liens_ct_json || '[]')) as string[],
    cisOrphelin: Number(r.orphan_cis) === 1,
  };
}

export async function getDisponibilitesByCis(db: D1Database, rev: number, cis: string) {
  return selectDisponibilites(db, rev, [cis]);
}

async function selectDisponibilites(db: D1Database, rev: number, ids: string[]) {
  const { results } = await db
    .prepare(
      `SELECT cis, cip13, portee, code_statut, libelle_statut, date_debut,
              date_maj, date_remise_dispo, url_ansm, orphan_cis
       FROM disponibilites
       WHERE cis IN (SELECT value FROM json_each(?)) AND ${ACTIVE_PREDICATE}
       ORDER BY date_maj DESC, code_statut ASC, row_key ASC`
    )
    .bind(JSON.stringify(ids), rev, rev)
    .all<Record<string, unknown>>();

  return results.map(mapDispoRow);
}

export function mapDispoRow(r: Record<string, unknown>) {
  return {
    cis: String(r.cis),
    cip13: (r.cip13 as string | null) ?? null,
    portee: String(r.portee) as 'cis' | 'cip13',
    codeStatut: String(r.code_statut),
    libelleStatut: String(r.libelle_statut),
    dateDebut: (r.date_debut as string | null) ?? null,
    dateMiseAJour: (r.date_maj as string | null) ?? null,
    dateRemiseDisposition: (r.date_remise_dispo as string | null) ?? null,
    urlAnsm: (r.url_ansm as string | null) ?? null,
    cisOrphelin: Number(r.orphan_cis) === 1,
  };
}

export async function getInfosByCis(db: D1Database, rev: number, cis: string) {
  return selectInfos(db, rev, [cis]);
}

async function selectInfos(db: D1Database, rev: number, ids: string[]) {
  const { results } = await db
    .prepare(
      `SELECT cis, date_debut, date_fin, texte_brut, liens_json, orphan_cis
       FROM infos_importantes
       WHERE cis IN (SELECT value FROM json_each(?)) AND ${ACTIVE_PREDICATE}
       ORDER BY date_debut DESC, row_key ASC`
    )
    .bind(JSON.stringify(ids), rev, rev)
    .all<Record<string, unknown>>();

  return results.map(mapInfoRow);
}

export function mapInfoRow(r: Record<string, unknown>) {
  return {
    cis: String(r.cis),
    dateDebut: (r.date_debut as string | null) ?? null,
    dateFin: (r.date_fin as string | null) ?? null,
    texteBrut: String(r.texte_brut),
    liens: JSON.parse(String(r.liens_json || '[]')) as Array<{ texte: string; url: string }>,
    cisOrphelin: Number(r.orphan_cis) === 1,
  };
}

export async function getGeneriquesByCis(db: D1Database, rev: number, cis: string) {
  return selectGeneriques(db, rev, [cis]);
}

async function selectGeneriques(db: D1Database, rev: number, ids: string[]) {
  const { results } = await db
    .prepare(
      `SELECT groupe_id, groupe_libelle, cis, type_generique, type_libelle, ordre_tri, orphan_cis
       FROM generiques
       WHERE cis IN (SELECT value FROM json_each(?)) AND ${ACTIVE_PREDICATE}
       ORDER BY groupe_id ASC, CAST(ordre_tri AS INTEGER) ASC, type_generique ASC`
    )
    .bind(JSON.stringify(ids), rev, rev)
    .all<Record<string, unknown>>();

  return results.map((r) => ({
    groupeId: String(r.groupe_id),
    libelleGroupe: String(r.groupe_libelle),
    cis: String(r.cis),
    typeCode: String(r.type_generique),
    typeLibelle: String(r.type_libelle),
    ordreTri: String(r.ordre_tri),
    cisOrphelin: Number(r.orphan_cis) === 1,
  }));
}

export async function getFullMedicamentFiche(db: D1Database, rev: number, cis: string) {
  const [ficheRes, presRes, avisRes, dispoRes, infoRes] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT detail_json FROM medicament_fiches
         WHERE cis = ? AND ${ACTIVE_PREDICATE}
         LIMIT 1`
      )
      .bind(cis, rev, rev),
    db
      .prepare(
        `SELECT cip13, cip7, cis, libelle, statut_administratif, etat_commercialisation,
                date_declaration, agrement_collectivites, taux_remboursement_raw,
                taux_remboursement_json, prix_ht, prix_public, honoraires,
                indications_remboursement, orphan_cis
         FROM presentations
         WHERE cis = ? AND ${ACTIVE_PREDICATE}
         ORDER BY cip13 ASC`
      )
      .bind(cis, rev, rev),
    db
      .prepare(
        `SELECT cis, code_dossier_has, smr_json, asmr_json, liens_ct_json, last_date_avis, orphan_cis
         FROM avis_has
         WHERE cis = ? AND ${ACTIVE_PREDICATE}
         ORDER BY last_date_avis DESC, code_dossier_has ASC`
      )
      .bind(cis, rev, rev),
    db
      .prepare(
        `SELECT cis, cip13, portee, code_statut, libelle_statut, date_debut,
                date_maj, date_remise_dispo, url_ansm, orphan_cis
         FROM disponibilites
         WHERE cis = ? AND ${ACTIVE_PREDICATE}
         ORDER BY date_maj DESC, code_statut ASC, row_key ASC`
      )
      .bind(cis, rev, rev),
    db
      .prepare(
        `SELECT cis, date_debut, date_fin, texte_brut, liens_json, orphan_cis
         FROM infos_importantes
         WHERE cis = ? AND ${ACTIVE_PREDICATE}
         ORDER BY date_debut DESC, row_key ASC`
      )
      .bind(cis, rev, rev),
  ]);

  const row = ficheRes?.results[0] as { detail_json: string } | undefined;
  if (!row) return null;
  const base = JSON.parse(row.detail_json) as MedicamentDetail;

  const presentations = (presRes?.results ?? []).map(mapPresentationRow);
  const avisHas = (avisRes?.results ?? []).map(mapAvisHasRow);
  const disponibilites = (dispoRes?.results ?? []).map(mapDispoRow);
  const informationsImportantes = (infoRes?.results ?? []).map(mapInfoRow);

  let membresGroupeGenerique: unknown[] = [];
  if (base.groupeGenerique) {
    const genRes = await db
      .prepare(
        `SELECT g.cis, g.type_generique, g.type_libelle, g.ordre_tri, m.denomination, g.orphan_cis
         FROM generiques g
         LEFT JOIN medicament_fiches m
           ON m.cis = g.cis AND m.valid_from_rev <= ? AND (m.valid_to_rev IS NULL OR m.valid_to_rev > ?)
         WHERE g.groupe_id = ? AND g.valid_from_rev <= ? AND (g.valid_to_rev IS NULL OR g.valid_to_rev > ?)
         ORDER BY CAST(g.ordre_tri AS INTEGER) ASC, g.cis ASC`
      )
      .bind(rev, rev, base.groupeGenerique.groupeId, rev, rev)
      .all<Record<string, unknown>>();
    membresGroupeGenerique = genRes.results.map((g) => ({
      cis: String(g.cis),
      denomination: (g.denomination as string | null) ?? null,
      typeCode: String(g.type_generique),
      typeLibelle: String(g.type_libelle),
      ordreTri: String(g.ordre_tri),
      cisOrphelin: Number(g.orphan_cis) === 1,
    }));
  }

  return {
    ...base,
    presentations,
    avisHas,
    disponibilites,
    informationsImportantes,
    membresGroupeGenerique,
  };
}

export async function queryAvisHas(
  db: D1Database,
  rev: number,
  parsed: { cis?: string; dossier?: string; smr?: string; asmr?: string; page: number; limit: number },
  opts?: { parserVersion?: string | null; counts?: Record<string, number> | null }
): Promise<{ items: ReturnType<typeof mapAvisHasRow>[]; total: number }> {
  const v11 = isParserV11(opts?.parserVersion ?? null);
  const offset = (parsed.page - 1) * parsed.limit;
  const hasFilter = Boolean(parsed.cis || parsed.dossier || parsed.smr || parsed.asmr);

  if (v11 && (parsed.smr || parsed.asmr)) {
    const primaryKind = parsed.smr ? 'smr' : 'asmr';
    const primaryLevel = normalizeText((parsed.smr ?? parsed.asmr)!);
    const where: string[] = [
      'l.kind = ?',
      'l.level_norm = ?',
      'l.valid_from_rev <= ?',
      '(l.valid_to_rev IS NULL OR l.valid_to_rev > ?)',
    ];
    const params: Array<string | number> = [primaryKind, primaryLevel, rev, rev];

    if (parsed.smr && parsed.asmr) {
      where.push(`EXISTS (
        SELECT 1 FROM avis_has_levels l2
        WHERE l2.kind = 'asmr' AND l2.level_norm = ?
          AND l2.last_date_avis = l.last_date_avis
          AND l2.cis = l.cis
          AND l2.code_dossier_has = l.code_dossier_has
          AND l2.valid_from_rev <= ? AND (l2.valid_to_rev IS NULL OR l2.valid_to_rev > ?)
      )`);
      params.push(normalizeText(parsed.asmr), rev, rev);
    }
    if (parsed.cis) {
      where.push('l.cis = ?');
      params.push(parsed.cis);
    }
    if (parsed.dossier) {
      where.push('l.code_dossier_has = ?');
      params.push(parsed.dossier);
    }

    const whereSql = where.join(' AND ');
    const countRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM avis_has_levels l WHERE ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();
    const total = countRow?.total ?? 0;
    if (offset >= total) return { items: [], total };

    const { results } = await db
      .prepare(
        `SELECT a.cis, a.code_dossier_has, a.smr_json, a.asmr_json, a.liens_ct_json, a.last_date_avis, a.orphan_cis
         FROM avis_has_levels l
         JOIN avis_has a
           ON a.cis = l.cis
          AND a.code_dossier_has = l.code_dossier_has
          AND a.valid_from_rev <= ? AND (a.valid_to_rev IS NULL OR a.valid_to_rev > ?)
         WHERE ${whereSql}
         ORDER BY l.last_date_avis DESC, l.cis ASC, l.code_dossier_has ASC
         LIMIT ? OFFSET ?`
      )
      .bind(rev, rev, ...params, parsed.limit, offset)
      .all<Record<string, unknown>>();

    return { items: results.map(mapAvisHasRow), total };
  }

  const where = ['valid_from_rev <= ?', '(valid_to_rev IS NULL OR valid_to_rev > ?)'];
  const params: Array<string | number> = [rev, rev];
  if (parsed.cis) { where.push('cis = ?'); params.push(parsed.cis); }
  if (parsed.dossier) { where.push('code_dossier_has = ?'); params.push(parsed.dossier); }
  // Repli si parser_version < 1.1.0 : comparer la valeur exacte du niveau.
  for (const key of ['smr', 'asmr'] as const) {
    const level = parsed[key];
    if (!level) continue;
    where.push(`EXISTS (
      SELECT 1 FROM json_each(${key}_json) entry
      WHERE lower(replace(replace(json_extract(entry.value, '$.valeur'), 'é', 'e'), 'É', 'e')) = ?
    )`);
    params.push(level.toLowerCase().replaceAll('é', 'e'));
  }

  const whereSql = where.join(' AND ');
  let total: number;
  if (!hasFilter && opts?.counts?.avis_has !== undefined) {
    total = opts.counts.avis_has;
  } else {
    const countRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM avis_has WHERE ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();
    total = countRow?.total ?? 0;
  }
  if (offset >= total) return { items: [], total };

  const { results } = await db
    .prepare(
      `SELECT cis, code_dossier_has, smr_json, asmr_json, liens_ct_json, last_date_avis, orphan_cis
       FROM avis_has WHERE ${whereSql}
       ORDER BY last_date_avis DESC, cis ASC, code_dossier_has ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.limit, offset)
    .all<Record<string, unknown>>();

  return { items: results.map(mapAvisHasRow), total };
}
