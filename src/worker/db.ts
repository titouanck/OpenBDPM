import { API_VERSION, ATTRIBUTION_INFO, DEGRADED_AFTER_MS, SYNC_INTERVAL_MINUTES } from '../shared/constants.js';
import {
  areDosagesCompatible,
  equivalentQuantityTokens,
  isConcentrationMismatch,
  parseDosageExpression,
} from '../shared/dosage.js';
import { damerauLevenshtein, normalizeText, tokenize } from '../shared/normalize.js';
import type { ApiMeta, ExportArtifact, MedicamentDetail, MedicamentSummary } from '../shared/types.js';

export interface ActiveContext {
  readonly activeRev: number | null;
  readonly previousRev: number | null;
  readonly lastAttemptAt: string | null;
  readonly lastAttemptStatus: string | null;
  readonly lastAttemptError: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastPublishedAt: string | null;
  readonly officialDates: Record<string, string | null>;
  readonly counts: Record<string, number> | null;
  readonly exports: ExportArtifact[];
  readonly manifestJson: string | null;
}

const ACTIVE_PREDICATE = 'valid_from_rev <= ? AND (valid_to_rev IS NULL OR valid_to_rev > ?)';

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
  substanceOnly: boolean
): void {
  if (token.length >= 3 && !/^\d+$/.test(token)) {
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
  const ptrRow = await db
    .prepare('SELECT active_rev, previous_rev FROM active_pointer WHERE id = 1')
    .first<{ active_rev: number | null; previous_rev: number | null }>();

  const stateRow = await db
    .prepare(
      `SELECT last_attempt_at, last_attempt_status, last_attempt_error,
              last_success_at, last_published_at
       FROM sync_state WHERE id = 1`
    )
    .first<{
      last_attempt_at: string | null;
      last_attempt_status: string | null;
      last_attempt_error: string | null;
      last_success_at: string | null;
      last_published_at: string | null;
    }>();

  const activeRev = ptrRow?.active_rev ?? null;
  const previousRev = ptrRow?.previous_rev ?? null;

  let officialDates: Record<string, string | null> = {};
  let counts: Record<string, number> | null = null;
  let exportsList: ExportArtifact[] = [];
  let manifestJson: string | null = null;

  if (activeRev !== null) {
    const rel = await db
      .prepare('SELECT manifest_json, source_dates_json, counts_json, exports_json FROM releases WHERE rev = ?')
      .bind(activeRev)
      .first<{
        manifest_json: string;
        source_dates_json: string;
        counts_json: string;
        exports_json: string | null;
      }>();
    if (rel) {
      manifestJson = rel.manifest_json;
      try {
        officialDates = JSON.parse(rel.source_dates_json) as Record<string, string | null>;
      } catch {
        officialDates = {};
      }
      try {
        counts = JSON.parse(rel.counts_json) as Record<string, number>;
      } catch {
        counts = null;
      }
      try {
        exportsList = rel.exports_json ? (JSON.parse(rel.exports_json) as ExportArtifact[]) : [];
      } catch {
        exportsList = [];
      }
    }
  }

  return {
    activeRev,
    previousRev,
    lastAttemptAt: stateRow?.last_attempt_at ?? null,
    lastAttemptStatus: stateRow?.last_attempt_status ?? null,
    lastAttemptError: stateRow?.last_attempt_error ?? null,
    lastSuccessAt: stateRow?.last_success_at ?? null,
    lastPublishedAt: stateRow?.last_published_at ?? null,
    officialDates,
    counts,
    exports: exportsList,
    manifestJson,
  };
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
    message: isDegraded
      ? lagMs !== null && lagMs > DEGRADED_AFTER_MS
        ? 'État dégradé : au moins deux cycles horaires de vérification ont été manqués. La dernière version valide reste servie.'
        : 'État dégradé : la dernière tentative de synchronisation a échoué. La dernière version valide reste servie.'
      : 'Service opérationnel. Données à jour selon le dernier contrôle réussi.',
    datesOfficielles: ctx.officialDates,
    volumetrie: ctx.counts,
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
  for (const tok of tokens) {
    if (tok.length < 4 || /^\d+$/.test(tok)) continue;
    const prefix2 = tok.slice(0, 2);
    const { results } = await db
      .prepare(
        `SELECT term FROM search_terms
         WHERE prefix2 = ? AND ${ACTIVE_PREDICATE}
         LIMIT 300`
      )
      .bind(prefix2, rev, rev)
      .all<{ term: string }>();

    const maxDist = tok.length >= 7 ? 2 : 1;
    let bestTerm: string | null = null;
    let bestDist = maxDist + 1;
    for (const row of results) {
      if (Math.abs(row.term.length - tok.length) > maxDist) continue;
      const dist = damerauLevenshtein(tok, row.term);
      if (dist > 0 && dist < bestDist) {
        bestDist = dist;
        bestTerm = row.term;
      }
    }
    if (bestTerm) expanded.add(bestTerm);
  }
  return Array.from(expanded);
}

export async function searchMedicaments(
  db: D1Database,
  rev: number,
  filters: MedicamentSearchFilters
): Promise<{ items: Record<string, unknown>[]; total: number }> {
  const where: string[] = [`m.valid_from_rev <= ?`, `(m.valid_to_rev IS NULL OR m.valid_to_rev > ?)`];
  const params: Array<string | number> = [rev, rev];

  // 1. Liste explicite de CIS (?cis=60234100,61266250)
  if (filters.cis) {
    const cisList = Array.from(new Set(filters.cis.split(',').map((c) => c.trim()).filter(Boolean)));
    const placeholders = cisList.map(() => '?').join(',');
    where.push(`m.cis IN (${placeholders})`);
    params.push(...cisList);
  }

  // 2. Recherche par identifiant exact (jamais corrigé) ou texte
  const rawSearch = filters.search?.trim() ?? '';
  let exactIdentifierCis: string | null = null;
  let queryDosage = rawSearch ? parseDosageExpression(rawSearch) : null;
  let searchNorm = '';
  let rankExpr = 'm.denomination_norm ASC, m.cis ASC';

  if (rawSearch) {
    if (/^\d{4,15}$/.test(rawSearch)) {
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
        exactIdentifierCis = rawSearch;
      }
    } else {
      searchNorm = normalizeText(rawSearch);
      const tokens = tokenize(rawSearch);
      const dosageVariants = queryDosage ? equivalentQuantityTokens(queryDosage).map(normalizeText) : [];
      // Si la requête contient une expression de dosage pure, on filtre les variantes compatibles.
      const nonDosageTokens = queryDosage
        ? tokens.filter((t) => !/^\d+$/.test(t) && !['g', 'mg', 'ug', 'mcg', 'gr', 'kg', 'ml', 'cl', 'dl', 'l', 'ui'].includes(t))
        : tokens;

      const mainParts: string[] = [];
      const mainParams: Array<string | number> = [];

      if (nonDosageTokens.length > 0) {
        const tokenWhere: string[] = [];
        const tokenParams: Array<string | number> = [];
        for (const w of nonDosageTokens) {
          pushTokenLookupClause(tokenWhere, tokenParams, w, rev, false);
        }
        mainParts.push(`(${tokenWhere.join(' AND ')})`);
        mainParams.push(...tokenParams);
      }
      if (queryDosage && dosageVariants.length > 0) {
        const dParts = dosageVariants.map(() => `m.denomination_norm LIKE ?`);
        mainParts.push(`(${dParts.join(' OR ')})`);
        for (const dv of dosageVariants) mainParams.push(`%${dv}%`);
      }

      if (mainParts.length > 0) {
        const strictClause = `(${mainParts.join(' AND ')})`;
        where.push(strictClause);
        params.push(...mainParams);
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
        pushTokenLookupClause(where, params, st, rev, true);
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
    where.push(`m.forme_norm LIKE ?`);
    params.push(`%${normalizeText(filters.forme)}%`);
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

  if (filters.generique !== undefined) {
    where.push(`m.has_generique = ?`);
    params.push(filters.generique ? 1 : 0);
  }
  if (filters.rupture !== undefined) {
    where.push(`m.has_rupture = ?`);
    params.push(filters.rupture ? 1 : 0);
  }
  if (filters.mitm !== undefined) {
    where.push(`m.is_mitm = ?`);
    params.push(filters.mitm ? 1 : 0);
  }

  const runSearchQuery = async (whereSql: string, queryParams: Array<string | number>) => {
    const countRow = await db
      .prepare(`SELECT COUNT(*) AS total FROM medicament_fiches m WHERE ${whereSql}`)
      .bind(...queryParams)
      .first<{ total: number }>();
    const total = countRow?.total ?? 0;

    let orderSql = 'm.denomination_norm ASC, m.cis ASC';
    const orderParams: Array<string | number> = [];
    if (filters.sort === 'denomination') orderSql = 'm.denomination_norm ASC, m.cis ASC';
    else if (filters.sort === '-denomination') orderSql = 'm.denomination_norm DESC, m.cis ASC';
    else if (filters.sort === 'cis') orderSql = 'm.cis ASC';
    else if (filters.sort === '-cis') orderSql = 'm.cis DESC';
    else if (rawSearch && !/^\d{4,15}$/.test(rawSearch) && searchNorm) {
      orderSql = rankExpr;
      orderParams.push(searchNorm, `${searchNorm}%`, searchNorm, rev, rev);
    }

    const offset = (filters.page - 1) * filters.limit;
    const { results } = await db
      .prepare(
        `SELECT m.cis, m.summary_json, m.denomination
         FROM medicament_fiches m
         WHERE ${whereSql}
         ORDER BY ${orderSql}
         LIMIT ? OFFSET ?`
      )
      .bind(...queryParams, ...orderParams, filters.limit, offset)
      .all<{ cis: string; summary_json: string; denomination: string }>();

    return { total, results };
  };

  let { total, results } = await runSearchQuery(where.join(' AND '), params);

  // Tolérance aux fautes légères uniquement si aucun résultat strict et recherche textuelle non numérique.
  if (total === 0 && rawSearch && !/^\d{4,15}$/.test(rawSearch) && !exactIdentifierCis && !queryDosage) {
    const tokens = tokenize(rawSearch);
    const fuzzyTokens = await resolveFuzzyTerms(db, rev, tokens);
    if (fuzzyTokens.length > 0) {
      const fuzzyFilters: MedicamentSearchFilters = {
        ...filters,
        search: fuzzyTokens.join(' '),
      };
      // Rebuild with fuzzy tokens (1 seul niveau, pas de boucle infinie)
      const fuzzyWhere: string[] = [`m.valid_from_rev <= ?`, `(m.valid_to_rev IS NULL OR m.valid_to_rev > ?)`];
      const fuzzyParams: Array<string | number> = [rev, rev];
      for (const ft of fuzzyTokens) {
        pushTokenLookupClause(fuzzyWhere, fuzzyParams, ft, rev, false);
      }
      if (filters.substance) {
        for (const st of tokenize(filters.substance)) {
          pushTokenLookupClause(fuzzyWhere, fuzzyParams, st, rev, true);
        }
      }
      if (filters.voie) {
        fuzzyWhere.push(
          `EXISTS (SELECT 1 FROM medicament_voies v WHERE v.cis = m.cis AND v.voie_norm = ? AND v.valid_from_rev <= ? AND (v.valid_to_rev IS NULL OR v.valid_to_rev > ?))`
        );
        fuzzyParams.push(normalizeText(filters.voie), rev, rev);
      }
      if (filters.forme) {
        fuzzyWhere.push(`m.forme_norm LIKE ?`);
        fuzzyParams.push(`%${normalizeText(filters.forme)}%`);
      }
      if (filters.remboursement !== undefined || filters.commercialisation !== undefined) {
        const pc = [`p.cis = m.cis`, `p.valid_from_rev <= ?`, `(p.valid_to_rev IS NULL OR p.valid_to_rev > ?)`];
        fuzzyParams.push(rev, rev);
        if (filters.remboursement !== undefined) { pc.push(`p.remboursee = ?`); fuzzyParams.push(filters.remboursement ? 1 : 0); }
        if (filters.commercialisation !== undefined) { pc.push(`p.commercialisee = ?`); fuzzyParams.push(filters.commercialisation ? 1 : 0); }
        fuzzyWhere.push(`EXISTS (SELECT 1 FROM presentations p WHERE ${pc.join(' AND ')})`);
      }
      if (filters.generique !== undefined) { fuzzyWhere.push(`m.has_generique = ?`); fuzzyParams.push(filters.generique ? 1 : 0); }
      if (filters.rupture !== undefined) { fuzzyWhere.push(`m.has_rupture = ?`); fuzzyParams.push(filters.rupture ? 1 : 0); }
      if (filters.mitm !== undefined) { fuzzyWhere.push(`m.is_mitm = ?`); fuzzyParams.push(filters.mitm ? 1 : 0); }

      void fuzzyFilters;
      const fuzzyRes = await runSearchQuery(fuzzyWhere.join(' AND '), fuzzyParams);
      total = fuzzyRes.total;
      results = fuzzyRes.results;
    }
  }

  // Filtrage strict de sécurité contre confusion concentration vs quantité
  if (queryDosage && !queryDosage.isConcentration && results.length > 0) {
    results = results.filter((row) => {
      if (isConcentrationMismatch(queryDosage, row.denomination)) return false;
      const candidateDosage = parseDosageExpression(row.denomination);
      if (!candidateDosage) return true;
      return areDosagesCompatible(queryDosage, candidateDosage);
    });
  }

  const includes = new Set((filters.include ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const items: Record<string, unknown>[] = [];

  for (const row of results) {
    const summary = JSON.parse(row.summary_json) as MedicamentSummary;
    const projected = projectFields(summary as unknown as Record<string, unknown>, filters.fields);
    if (includes.size > 0) {
      if (includes.has('presentations')) {
        projected.presentations = await getPresentationsByCis(db, rev, row.cis);
      }
      if (includes.has('avisHas')) {
        projected.avisHas = await getAvisHasByCis(db, rev, row.cis);
      }
      if (includes.has('disponibilites')) {
        projected.disponibilites = await getDisponibilitesByCis(db, rev, row.cis);
      }
      if (includes.has('informationsImportantes')) {
        projected.informationsImportantes = await getInfosByCis(db, rev, row.cis);
      }
      if (includes.has('generiques')) {
        projected.generiques = await getGeneriquesByCis(db, rev, row.cis);
      }
    }
    items.push(projected);
  }

  return { items, total };
}

export async function getPresentationsByCis(db: D1Database, rev: number, cis: string) {
  const { results } = await db
    .prepare(
      `SELECT cip13, cip7, cis, libelle, statut_administratif, etat_commercialisation,
              date_declaration, agrement_collectivites, taux_remboursement_raw,
              taux_remboursement_json, prix_ht, prix_public, honoraires,
              indications_remboursement, orphan_cis
       FROM presentations
       WHERE cis = ? AND ${ACTIVE_PREDICATE}
       ORDER BY cip13 ASC`
    )
    .bind(cis, rev, rev)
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
  const { results } = await db
    .prepare(
      `SELECT cis, code_dossier_has, smr_json, asmr_json, liens_ct_json, last_date_avis, orphan_cis
       FROM avis_has
       WHERE cis = ? AND ${ACTIVE_PREDICATE}
       ORDER BY last_date_avis DESC, code_dossier_has ASC`
    )
    .bind(cis, rev, rev)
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
  const { results } = await db
    .prepare(
      `SELECT cis, cip13, portee, code_statut, libelle_statut, date_debut,
              date_maj, date_remise_dispo, url_ansm, orphan_cis
       FROM disponibilites
       WHERE cis = ? AND ${ACTIVE_PREDICATE}
       ORDER BY date_maj DESC, code_statut ASC`
    )
    .bind(cis, rev, rev)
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
  const { results } = await db
    .prepare(
      `SELECT cis, date_debut, date_fin, texte_brut, liens_json, orphan_cis
       FROM infos_importantes
       WHERE cis = ? AND ${ACTIVE_PREDICATE}
       ORDER BY date_debut DESC`
    )
    .bind(cis, rev, rev)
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
  const { results } = await db
    .prepare(
      `SELECT groupe_id, groupe_libelle, cis, type_generique, type_libelle, ordre_tri, orphan_cis
       FROM generiques
       WHERE cis = ? AND ${ACTIVE_PREDICATE}
       ORDER BY groupe_id ASC, CAST(ordre_tri AS INTEGER) ASC`
    )
    .bind(cis, rev, rev)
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
  const row = await db
    .prepare(
      `SELECT detail_json FROM medicament_fiches
       WHERE cis = ? AND ${ACTIVE_PREDICATE}
       LIMIT 1`
    )
    .bind(cis, rev, rev)
    .first<{ detail_json: string }>();

  if (!row) return null;
  const base = JSON.parse(row.detail_json) as MedicamentDetail;

  const [presentations, avisHas, disponibilites, informationsImportantes] = await Promise.all([
    getPresentationsByCis(db, rev, cis),
    getAvisHasByCis(db, rev, cis),
    getDisponibilitesByCis(db, rev, cis),
    getInfosByCis(db, rev, cis),
  ]);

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
