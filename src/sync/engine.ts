import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseCompositions,
  parseCpd,
  parseDisponibilites,
  parseGeneriques,
  parseHasAsmr,
  parseHasLiens,
  parseHasSmr,
  parseInfosImportantes,
  parseMitm,
  parsePresentations,
  parseSpecialites,
} from '../shared/bdpm-parsers.js';
import {
  BDPM_DOWNLOAD_PAGE_URL,
  BDPM_SOURCES,
  CATALOG_NAMES,
  catalogR2Key,
  PARSER_VERSION,
  type BdpmSourceId,
} from '../shared/constants.js';
import { dosageIndexToken, extractDosages } from '../shared/dosage.js';
import { normalizeText, tokenize } from '../shared/normalize.js';
import type {
  ExportArtifact,
  HasEvaluationEntry,
  MedicamentDetail,
  MedicamentSummary,
  ParsedDataset,
  SourceFileMetadata,
} from '../shared/types.js';
import { sha256NodeBytes, sha256NodeText } from './crypto-node.js';
import type { SqlParam, SyncDb } from './d1-client.js';
import {
  extractFilenameFromDisposition,
  parseDownloadPageHtml,
  safeFetchBdpm,
  type DiscoveredResource,
} from './discovery.js';
import { generateAndUploadCatalogs } from './catalogs.js';
import { generateAndUploadExports, type GeneratedExports, type SourceLoader } from './exports.js';
import type { ObjectStorage } from './storage.js';
import type { ValidationAnomaly } from './validation.js';

export type SyncStatus =
  | 'completed'
  | 'no_change'
  | 'paused_budget'
  | 'paused_timeout'
  | 'locked'
  | 'failed';

export interface SyncOptions {
  readonly mode: 'online' | 'replay';
  readonly db: SyncDb;
  readonly storage: ObjectStorage;
  readonly localRawDir?: string;
  readonly now?: () => Date;
  readonly dailyWriteBudget?: number;
  readonly dailyReadBudget?: number;
  readonly maxRunDurationMs?: number;
  readonly lockTtlMs?: number;
  readonly staticRevalidateIntervalMs?: number;
  readonly allowSmallFixture?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly skipExports?: boolean;
  readonly batchSize?: number;
  readonly forceReprocess?: boolean;
}

export interface SyncResult {
  readonly runId: string;
  readonly status: SyncStatus;
  readonly rev: number | null;
  readonly rowsWritten: number;
  readonly rowsRead: number;
  readonly filesChecked: number;
  readonly filesChanged: number;
  readonly anomalies: ValidationAnomaly[];
  readonly exports?: GeneratedExports;
  readonly message: string;
  readonly resumedFromCursor?: boolean;
}

interface SnapshotPayload {
  readonly pageDate: string | null;
  readonly collectedAt: string;
  readonly sources: SourceFileMetadata[];
  readonly unknownResources: DiscoveredResource[];
  readonly missingSources: BdpmSourceId[];
  readonly revalidatedStatics?: boolean;
}

interface CursorState {
  readonly tableIndex: number;
  readonly phase: 'close' | 'insert';
  readonly rowOffset: number;
  readonly filesChanged: number;
}

interface ChangeEntry {
  readonly entityType: string;
  readonly entityId: string;
  readonly cis: string | null;
  readonly changeType: 'added' | 'updated' | 'removed';
  readonly dateOfficielle: string | null;
  readonly summary: Record<string, unknown>;
}

const LOCK_NAME = 'bdpm_sync_main';
const TABLE_PLAN_COUNT = 13;

const MINIMUM_EXPECTED_ROWS: Partial<Record<BdpmSourceId, number>> = {
  specialites: 1000,
  presentations: 1000,
  compositions: 1000,
};

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function acquireLock(db: SyncDb, ownerId: string, now: Date, ttlMs: number): Promise<boolean> {
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
  // Un seul UPSERT conditionnel, même en cas de deux démarrages simultanés.
  const result = await db.execute(
    `INSERT INTO sync_locks (lock_name, owner_id, acquired_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(lock_name) DO UPDATE SET
       owner_id = excluded.owner_id,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at
     WHERE sync_locks.expires_at <= excluded.acquired_at
        OR sync_locks.owner_id = excluded.owner_id`,
    [LOCK_NAME, ownerId, nowIso, expiresIso]
  );
  return result.changes > 0;
}

async function releaseLock(db: SyncDb, ownerId: string): Promise<void> {
  await db.execute('DELETE FROM sync_locks WHERE lock_name = ? AND owner_id = ?', [LOCK_NAME, ownerId]);
}

async function getDailyUsage(db: SyncDb, day: string): Promise<{ written: number; read: number }> {
  const rows = await db.query<{ rows_written: number; rows_read: number }>(
    'SELECT rows_written, rows_read FROM d1_usage_daily WHERE day = ?',
    [day]
  );
  return { written: rows[0]?.rows_written ?? 0, read: rows[0]?.rows_read ?? 0 };
}

async function addDailyUsage(
  db: SyncDb,
  day: string,
  deltaWritten: number,
  deltaRead: number,
  nowIso: string
): Promise<void> {
  if (deltaWritten <= 0 && deltaRead <= 0) return;
  await db.execute(
    `INSERT INTO d1_usage_daily (day, rows_written, rows_read, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET
       rows_written = rows_written + excluded.rows_written,
       rows_read = rows_read + excluded.rows_read,
       updated_at = excluded.updated_at`,
    [day, deltaWritten, deltaRead, nowIso]
  );
}

function parseSingleSource<K extends keyof ParsedDataset>(sourceId: K, bytes: Uint8Array): ParsedDataset[K] {
  switch (sourceId) {
    case 'specialites': return parseSpecialites(bytes) as ParsedDataset[K];
    case 'presentations': return parsePresentations(bytes) as ParsedDataset[K];
    case 'compositions': return parseCompositions(bytes) as ParsedDataset[K];
    case 'has_smr': return parseHasSmr(bytes) as ParsedDataset[K];
    case 'has_asmr': return parseHasAsmr(bytes) as ParsedDataset[K];
    case 'has_liens': return parseHasLiens(bytes) as ParsedDataset[K];
    case 'generiques': return parseGeneriques(bytes) as ParsedDataset[K];
    case 'cpd': return parseCpd(bytes) as ParsedDataset[K];
    case 'disponibilites': return parseDisponibilites(bytes) as ParsedDataset[K];
    case 'mitm': return parseMitm(bytes) as ParsedDataset[K];
    case 'infos_importantes': return parseInfosImportantes(bytes) as ParsedDataset[K];
  }
}

function createSourceLoader(storage: ObjectStorage, snapshot: SnapshotPayload): SourceLoader {
  const byId = new Map(snapshot.sources.map((s) => [s.sourceId, s]));
  return async <K extends keyof ParsedDataset>(sourceId: K): Promise<ParsedDataset[K]> => {
    const meta = byId.get(sourceId);
    if (!meta) throw new Error(`Source absente du snapshot : ${sourceId}`);
    const bytes = await storage.get(meta.r2Key);
    if (!bytes) throw new Error(`Objet brut figé manquant dans R2 : ${meta.r2Key}`);
    return parseSingleSource(sourceId, bytes);
  };
}

interface TableRowDef {
  readonly pkValues: readonly SqlParam[];
  readonly pkKey: string;
  readonly hash: string;
  readonly insertValues: readonly SqlParam[];
  readonly cisForChange: string | null;
  readonly entityId: string;
  readonly officialDate: string | null;
  readonly changeSummary: Record<string, unknown>;
}

interface TableSyncPlan {
  readonly table: string;
  readonly entityType: string;
  readonly pkCols: readonly string[];
  readonly insertCols: readonly string[];
  readonly rows: TableRowDef[];
  readonly writeFactor: number;
  /** Expressions SQL décrivant une ligne retirée, absente des nouveaux fichiers. */
  readonly removedSql?: { readonly entityId: string; readonly summary: string };
}

/**
 * Construit une seule table MVCC en ne chargeant depuis R2 que les fichiers requis.
 * Permet de rester confortablement sous 512 Mio de RAM sur Cloud Run Jobs.
 */
async function buildTablePlanAt(
  index: number,
  loadSource: SourceLoader,
  validCisSet: Set<string>,
  officialDateBySource: Map<BdpmSourceId, string | null>
): Promise<TableSyncPlan> {
  switch (index) {
    case 0: {
      const presByCis = new Map<string, number>();
      const presFlagsByCis = new Map<string, number>();
      for (const p of (await loadSource('presentations')).rows) {
        presByCis.set(p.cis, (presByCis.get(p.cis) ?? 0) + 1);
        const presCommercialisee =
          p.etatCommercialisation.toLowerCase().includes('déclaration de commercialisation') &&
          !p.etatCommercialisation.toLowerCase().includes('arrêt');
        const remboursee = p.tauxRemboursement.length > 0;
        const bit = remboursee ? (presCommercialisee ? 8 : 4) : (presCommercialisee ? 2 : 1);
        presFlagsByCis.set(p.cis, (presFlagsByCis.get(p.cis) ?? 0) | bit);
      }
      const cpdByCis = new Map<string, string[]>();
      for (const r of (await loadSource('cpd')).rows) {
        const list = cpdByCis.get(r.cis) ?? [];
        list.push(r.condition);
        cpdByCis.set(r.cis, list);
      }
      const generByCis = new Map<string, { groupeId: string; libelleGroupe: string; typeCode: string; typeLibelle: string; ordreTri: string }>();
      for (const r of (await loadSource('generiques')).rows) {
        if (!generByCis.has(r.cis)) {
          generByCis.set(r.cis, {
            groupeId: r.groupeId,
            libelleGroupe: r.libelleGroupe,
            typeCode: r.typeCode,
            typeLibelle: r.typeLibelle,
            ordreTri: r.ordreTri,
          });
        }
      }
      const mitmByCis = new Map<string, { codeAtc: string | null; titulaire: string | null; exploitant: string | null; datePublication: string | null; urlBdpm: string | null }>();
      for (const r of (await loadSource('mitm')).rows) {
        mitmByCis.set(r.cis, {
          codeAtc: r.codeAtc,
          titulaire: r.titulaire,
          exploitant: r.exploitant,
          datePublication: r.datePublication,
          urlBdpm: r.urlBdpm,
        });
      }
      const ruptureCis = new Set<string>();
      const tensionCis = new Set<string>();
      for (const r of (await loadSource('disponibilites')).rows) {
        if (r.codeStatut === '1') ruptureCis.add(r.cis);
        if (r.codeStatut === '2') tensionCis.add(r.cis);
      }
      const compoByCis = new Map<string, MedicamentDetail['compositions'][number][]>();
      for (const c of (await loadSource('compositions')).rows) {
        const list = compoByCis.get(c.cis) ?? [];
        list.push({
          elementPharmaceutique: c.elementPharmaceutique,
          codeSubstance: c.codeSubstance,
          denominationSubstance: c.denominationSubstance,
          dosage: c.dosage,
          referenceDosage: c.referenceDosage,
          nature: c.nature,
          numeroLiaison: c.numeroLiaison,
        });
        compoByCis.set(c.cis, list);
      }
      const specs = (await loadSource('specialites')).rows;
      const ficheRows: TableRowDef[] = specs.map((s) => {
        const compos = compoByCis.get(s.cis) ?? [];
        const activeSubstances = Array.from(
          new Set(compos.filter((c) => c.nature === 'SA').map((c) => c.denominationSubstance))
        );
        const gen = generByCis.get(s.cis) ?? null;
        const mitm = mitmByCis.get(s.cis) ?? null;
        const cpd = cpdByCis.get(s.cis) ?? [];
        const commercialisee =
          s.etatCommercialisation.toLowerCase().includes('commercialis') &&
          !s.etatCommercialisation.toLowerCase().includes('non commercialis');

        const summary: MedicamentSummary = {
          cis: s.cis,
          denomination: s.denomination,
          formePharmaceutique: s.formePharmaceutique,
          voiesAdministration: s.voiesAdministration,
          etatCommercialisation: s.etatCommercialisation,
          statutAmm: s.statutAmm,
          surveillanceRenforcee: s.surveillanceRenforcee,
          estGenerique: gen !== null,
          estMitm: mitm !== null,
          codeAtc: mitm?.codeAtc ?? null,
          ruptureEnCours: ruptureCis.has(s.cis),
          tensionEnCours: tensionCis.has(s.cis),
          substancesActives: activeSubstances,
          nbPresentations: presByCis.get(s.cis) ?? 0,
        };
        const detail: MedicamentDetail = {
          ...summary,
          typeProcedureAmm: s.typeProcedureAmm,
          dateAmm: s.dateAmm,
          statutBdm: s.statutBdm,
          numeroAutorisationEuropeenne: s.numeroAutorisationEuropeenne,
          titulaires: s.titulaires,
          compositions: compos,
          conditionsPrescriptionDelivrance: cpd,
          groupeGenerique: gen,
          mitm,
        };
        const summaryJson = JSON.stringify(summary);
        const detailJson = JSON.stringify(detail);
        const presFlags = presFlagsByCis.get(s.cis) ?? 0;
        const hash = sha256NodeText(`${detailJson}|${presFlags}`).slice(0, 32);

        return {
          pkValues: [s.cis],
          pkKey: s.cis,
          hash,
          insertValues: [
            s.cis, s.denomination, normalizeText(s.denomination), s.formePharmaceutique,
            normalizeText(s.formePharmaceutique), s.statutAmm, s.typeProcedureAmm,
            s.etatCommercialisation, commercialisee ? 1 : 0, s.dateAmm, s.statutBdm,
            s.numeroAutorisationEuropeenne, s.titulaires.join('; '), s.surveillanceRenforcee ? 1 : 0,
            gen ? 1 : 0, ruptureCis.has(s.cis) ? 1 : 0, tensionCis.has(s.cis) ? 1 : 0,
            mitm ? 1 : 0, mitm?.codeAtc ?? null, gen?.groupeId ?? null,
            presFlags, summaryJson, detailJson,
          ],
          cisForChange: s.cis,
          entityId: s.cis,
          officialDate: officialDateBySource.get('specialites') ?? null,
          changeSummary: { denomination: s.denomination, etatCommercialisation: s.etatCommercialisation },
        };
      });

      return {
        table: 'medicament_fiches',
        entityType: 'medicament',
        pkCols: ['cis'],
        insertCols: [
          'cis', 'denomination', 'denomination_norm', 'forme', 'forme_norm',
          'statut_amm', 'type_procedure', 'etat_commercialisation', 'commercialisee',
          'date_amm', 'statut_bdm', 'numero_eur', 'titulaires', 'surveillance_renforcee',
          'has_generique', 'has_rupture', 'has_tension', 'is_mitm', 'code_atc',
          'groupe_generique_id', 'pres_flags', 'summary_json', 'detail_json',
        ],
        rows: ficheRows,
        writeFactor: 4,
        removedSql: {
          entityId: 'cis',
          summary: "json_object('denomination', denomination, 'etatCommercialisation', etat_commercialisation)",
        },
      };
    }

    case 1: {
      const rows = (await loadSource('presentations')).rows.map((p): TableRowDef => {
        const commercialisee =
          p.etatCommercialisation.toLowerCase().includes('déclaration de commercialisation') &&
          !p.etatCommercialisation.toLowerCase().includes('arrêt');
        const remboursee = p.tauxRemboursement.length > 0;
        const tauxJson = JSON.stringify(p.tauxRemboursement);
        return {
          pkValues: [p.cip13],
          pkKey: p.cip13,
          hash: sha256NodeText(JSON.stringify(p)).slice(0, 32),
          insertValues: [
            p.cip13, p.cip7, p.cis, p.libelle, p.statutAdministratif, p.etatCommercialisation,
            commercialisee ? 1 : 0, p.dateDeclarationCommercialisation, p.agrementCollectivites,
            p.tauxRemboursementBrut, tauxJson, remboursee ? 1 : 0,
            p.prixMedicamentEuro, p.prixPublicEuro, p.honorairesDispensationEuro,
            p.indicationsRemboursement, validCisSet.has(p.cis) ? 0 : 1,
          ],
          cisForChange: p.cis,
          entityId: p.cip13,
          officialDate: officialDateBySource.get('presentations') ?? null,
          changeSummary: { cip13: p.cip13, libelle: p.libelle, prixPublicEuro: p.prixPublicEuro },
        };
      });
      return {
        table: 'presentations',
        entityType: 'presentation',
        pkCols: ['cip13'],
        insertCols: [
          'cip13', 'cip7', 'cis', 'libelle', 'statut_administratif', 'etat_commercialisation',
          'commercialisee', 'date_declaration', 'agrement_collectivites',
          'taux_remboursement_raw', 'taux_remboursement_json', 'remboursee',
          'prix_ht', 'prix_public', 'honoraires', 'indications_remboursement', 'orphan_cis',
        ],
        rows,
        writeFactor: 3,
        removedSql: {
          entityId: 'cip13',
          summary: "json_object('cip13', cip13, 'libelle', libelle, 'prixPublicEuro', prix_public)",
        },
      };
    }

    case 2: {
      const subIndexMap = new Map<string, {
        cis: string; codeSubstance: string; nature: string;
        denomination: string; dosageSample: string | null; referenceSample: string | null;
      }>();
      for (const c of (await loadSource('compositions')).rows) {
        const subKey = `${c.cis}\x1f${c.codeSubstance}\x1f${c.nature}`;
        if (!subIndexMap.has(subKey)) {
          subIndexMap.set(subKey, {
            cis: c.cis,
            codeSubstance: c.codeSubstance,
            nature: c.nature,
            denomination: c.denominationSubstance,
            dosageSample: c.dosage,
            referenceSample: c.referenceDosage,
          });
        }
      }
      const rows: TableRowDef[] = Array.from(subIndexMap.values()).map((sub) => ({
        pkValues: [sub.cis, sub.codeSubstance, sub.nature],
        pkKey: `${sub.cis}\x1f${sub.codeSubstance}\x1f${sub.nature}`,
        hash: sha256NodeText([sub.denomination, sub.dosageSample ?? '', sub.referenceSample ?? ''].join('\x1f')).slice(0, 32),
        insertValues: [
          sub.cis, sub.codeSubstance, sub.nature, sub.denomination,
          normalizeText(sub.denomination), sub.dosageSample, sub.referenceSample,
          validCisSet.has(sub.cis) ? 0 : 1,
        ],
        cisForChange: sub.cis,
        entityId: `${sub.cis}:${sub.codeSubstance}:${sub.nature}`,
        officialDate: officialDateBySource.get('compositions') ?? null,
        changeSummary: { substance: sub.denomination, nature: sub.nature },
      }));
      return {
        table: 'medicament_substances',
        entityType: 'substance',
        pkCols: ['cis', 'code_substance', 'nature'],
        insertCols: ['cis', 'code_substance', 'nature', 'denomination', 'denomination_norm', 'dosage_sample', 'reference_sample', 'orphan_cis'],
        rows,
        writeFactor: 2,
      };
    }

    case 3: {
      const voieSeen = new Set<string>();
      const rows: TableRowDef[] = [];
      for (const s of (await loadSource('specialites')).rows) {
        for (const v of s.voiesAdministration) {
          const vn = normalizeText(v);
          if (!vn) continue;
          const pkKey = `${s.cis}\x1f${vn}`;
          if (voieSeen.has(pkKey)) continue;
          voieSeen.add(pkKey);
          rows.push({
            pkValues: [s.cis, vn],
            pkKey,
            hash: sha256NodeText(v).slice(0, 32),
            insertValues: [s.cis, vn, v],
            cisForChange: s.cis,
            entityId: `${s.cis}:${vn}`,
            officialDate: officialDateBySource.get('specialites') ?? null,
            changeSummary: { voie: v },
          });
        }
      }
      return {
        table: 'medicament_voies',
        entityType: 'voie',
        pkCols: ['cis', 'voie_norm'],
        insertCols: ['cis', 'voie_norm', 'voie_label'],
        rows,
        writeFactor: 2,
      };
    }

    case 4: {
      const rows = (await loadSource('disponibilites')).rows.map((d): TableRowDef => ({
        pkValues: [d.rowKey],
        pkKey: d.rowKey,
        hash: d.rowKey,
        insertValues: [
          d.rowKey, d.cis, d.cip13, d.portee, d.codeStatut, d.libelleStatut,
          d.dateDebut, d.dateMiseAJour, d.dateRemiseDisposition, d.urlAnsm,
          validCisSet.has(d.cis) ? 0 : 1,
        ],
        cisForChange: d.cis,
        entityId: d.cip13 ?? d.cis,
        officialDate: d.dateMiseAJour ?? officialDateBySource.get('disponibilites') ?? null,
        changeSummary: { codeStatut: d.codeStatut, libelleStatut: d.libelleStatut, cip13: d.cip13 },
      }));
      return {
        table: 'disponibilites',
        entityType: 'disponibilite',
        pkCols: ['row_key'],
        insertCols: ['row_key', 'cis', 'cip13', 'portee', 'code_statut', 'libelle_statut', 'date_debut', 'date_maj', 'date_remise_dispo', 'url_ansm', 'orphan_cis'],
        rows,
        writeFactor: 2,
        removedSql: {
          entityId: 'COALESCE(cip13, cis)',
          summary: "json_object('codeStatut', code_statut, 'libelleStatut', libelle_statut, 'cip13', cip13)",
        },
      };
    }

    case 5: {
      const rows = (await loadSource('generiques')).rows.map((g): TableRowDef => ({
        pkValues: [g.groupeId, g.cis, g.typeCode, g.ordreTri],
        pkKey: `${g.groupeId}\x1f${g.cis}\x1f${g.typeCode}\x1f${g.ordreTri}`,
        hash: sha256NodeText(JSON.stringify(g)).slice(0, 32),
        insertValues: [
          g.groupeId, g.cis, g.typeCode, g.ordreTri, g.libelleGroupe,
          normalizeText(g.libelleGroupe), g.typeLibelle, validCisSet.has(g.cis) ? 0 : 1,
        ],
        cisForChange: g.cis,
        entityId: `${g.groupeId}:${g.cis}`,
        officialDate: officialDateBySource.get('generiques') ?? null,
        changeSummary: { groupeId: g.groupeId, typeLibelle: g.typeLibelle },
      }));
      return {
        table: 'generiques',
        entityType: 'generique',
        pkCols: ['groupe_id', 'cis', 'type_generique', 'ordre_tri'],
        insertCols: ['groupe_id', 'cis', 'type_generique', 'ordre_tri', 'groupe_libelle', 'groupe_libelle_norm', 'type_libelle', 'orphan_cis'],
        rows,
        writeFactor: 2,
      };
    }

    case 6: {
      const linksByDossier = new Map<string, string[]>();
      for (const l of (await loadSource('has_liens')).rows) {
        const list = linksByDossier.get(l.codeDossierHas) ?? [];
        list.push(l.url);
        linksByDossier.set(l.codeDossierHas, list);
      }
      const avisMap = new Map<string, { cis: string; codeDossierHas: string; smr: HasEvaluationEntry[]; asmr: HasEvaluationEntry[]; lastDate: string | null }>();
      for (const s of (await loadSource('has_smr')).rows) {
        const k = `${s.cis}\x1f${s.codeDossierHas}`;
        const entry = avisMap.get(k) ?? { cis: s.cis, codeDossierHas: s.codeDossierHas, smr: [], asmr: [], lastDate: null };
        entry.smr.push({ motifEvaluation: s.motifEvaluation, dateAvis: s.dateAvis, valeur: s.valeur, libelle: s.libelle });
        if (s.dateAvis && (!entry.lastDate || s.dateAvis > entry.lastDate)) entry.lastDate = s.dateAvis;
        avisMap.set(k, entry);
      }
      for (const a of (await loadSource('has_asmr')).rows) {
        const k = `${a.cis}\x1f${a.codeDossierHas}`;
        const entry = avisMap.get(k) ?? { cis: a.cis, codeDossierHas: a.codeDossierHas, smr: [], asmr: [], lastDate: null };
        entry.asmr.push({ motifEvaluation: a.motifEvaluation, dateAvis: a.dateAvis, valeur: a.valeur, libelle: a.libelle });
        if (a.dateAvis && (!entry.lastDate || a.dateAvis > entry.lastDate)) entry.lastDate = a.dateAvis;
        avisMap.set(k, entry);
      }
      const rows: TableRowDef[] = Array.from(avisMap.values()).map((a) => {
        const liens = linksByDossier.get(a.codeDossierHas) ?? [];
        const smrJson = JSON.stringify(a.smr);
        const asmrJson = JSON.stringify(a.asmr);
        const liensJson = JSON.stringify(liens);
        return {
          pkValues: [a.cis, a.codeDossierHas],
          pkKey: `${a.cis}\x1f${a.codeDossierHas}`,
          hash: sha256NodeText(`${smrJson}|${asmrJson}|${liensJson}`).slice(0, 32),
          insertValues: [a.cis, a.codeDossierHas, smrJson, asmrJson, liensJson, a.lastDate, validCisSet.has(a.cis) ? 0 : 1],
          cisForChange: a.cis,
          entityId: `${a.cis}:${a.codeDossierHas}`,
          officialDate: a.lastDate ?? officialDateBySource.get('has_smr') ?? null,
          changeSummary: { codeDossierHas: a.codeDossierHas, nbSmr: a.smr.length, nbAsmr: a.asmr.length },
        };
      });
      return {
        table: 'avis_has',
        entityType: 'avis_has',
        pkCols: ['cis', 'code_dossier_has'],
        insertCols: ['cis', 'code_dossier_has', 'smr_json', 'asmr_json', 'liens_ct_json', 'last_date_avis', 'orphan_cis'],
        rows,
        writeFactor: 2,
      };
    }

    case 7: {
      const evalDossiers = new Set<string>();
      for (const s of (await loadSource('has_smr')).rows) evalDossiers.add(s.codeDossierHas);
      for (const a of (await loadSource('has_asmr')).rows) evalDossiers.add(a.codeDossierHas);
      const linksByDossier = new Map<string, string[]>();
      for (const l of (await loadSource('has_liens')).rows) {
        if (evalDossiers.has(l.codeDossierHas)) continue;
        const list = linksByDossier.get(l.codeDossierHas) ?? [];
        list.push(l.url);
        linksByDossier.set(l.codeDossierHas, list);
      }
      const rows: TableRowDef[] = Array.from(linksByDossier.entries()).map(([dossier, urls]) => {
        const liensJson = JSON.stringify(urls);
        return {
          pkValues: [dossier],
          pkKey: dossier,
          hash: sha256NodeText(liensJson).slice(0, 32),
          insertValues: [dossier, liensJson],
          cisForChange: null,
          entityId: dossier,
          officialDate: officialDateBySource.get('has_liens') ?? null,
          changeSummary: { codeDossierHas: dossier, nbLiens: urls.length },
        };
      });
      return {
        table: 'has_liens_sans_avis',
        entityType: 'has_lien_orphelin',
        pkCols: ['code_dossier_has'],
        insertCols: ['code_dossier_has', 'liens_json'],
        rows,
        writeFactor: 1,
      };
    }

    case 8: {
      const rows = (await loadSource('infos_importantes')).rows.map((info): TableRowDef => ({
        pkValues: [info.rowKey],
        pkKey: info.rowKey,
        hash: info.rowKey,
        insertValues: [info.rowKey, info.cis, info.dateDebut, info.dateFin, info.texteBrut, JSON.stringify(info.liens), validCisSet.has(info.cis) ? 0 : 1],
        cisForChange: info.cis,
        entityId: info.rowKey,
        officialDate: info.dateDebut ?? null,
        changeSummary: { dateDebut: info.dateDebut, dateFin: info.dateFin },
      }));
      return {
        table: 'infos_importantes',
        entityType: 'info_importante',
        pkCols: ['row_key'],
        insertCols: ['row_key', 'cis', 'date_debut', 'date_fin', 'texte_brut', 'liens_json', 'orphan_cis'],
        rows,
        writeFactor: 2,
      };
    }

    case 9: {
      const rows = (await loadSource('mitm')).rows.map((m): TableRowDef => ({
        pkValues: [m.cis],
        pkKey: m.cis,
        hash: sha256NodeText(JSON.stringify(m)).slice(0, 32),
        insertValues: [m.cis, m.codeAtc, m.denomination, m.titulaire, m.exploitant, m.datePublication, m.urlBdpm, validCisSet.has(m.cis) ? 0 : 1],
        cisForChange: m.cis,
        entityId: m.cis,
        officialDate: m.datePublication ?? officialDateBySource.get('mitm') ?? null,
        changeSummary: { codeAtc: m.codeAtc },
      }));
      return {
        table: 'mitm',
        entityType: 'mitm',
        pkCols: ['cis'],
        insertCols: ['cis', 'code_atc', 'denomination', 'titulaire', 'exploitant', 'date_publication', 'url_bdpm', 'orphan_cis'],
        rows,
        writeFactor: 1,
      };
    }

    case 10: {
      const termTypes = new Map<string, number>();
      for (const s of (await loadSource('specialites')).rows) {
        for (const t of tokenize(s.denomination)) {
          if (t.length >= 3 && !/^\d+$/.test(t)) termTypes.set(t, (termTypes.get(t) ?? 0) | 1);
        }
      }
      for (const c of (await loadSource('compositions')).rows) {
        for (const t of tokenize(c.denominationSubstance)) {
          if (t.length >= 3 && !/^\d+$/.test(t)) termTypes.set(t, (termTypes.get(t) ?? 0) | 2);
        }
      }
      const rows: TableRowDef[] = Array.from(termTypes.entries()).map(([term, mask]) => {
        const termType = mask === 3 ? 'both' : mask === 1 ? 'name' : 'substance';
        return {
          pkValues: [term],
          pkKey: term,
          hash: sha256NodeText(`${term}|${termType}`).slice(0, 32),
          insertValues: [term, term.slice(0, 2), termType],
          cisForChange: null,
          entityId: term,
          officialDate: null,
          changeSummary: { termType },
        };
      });
      return {
        table: 'search_terms',
        entityType: 'search_term',
        pkCols: ['term'],
        insertCols: ['term', 'prefix2', 'term_type'],
        rows,
        writeFactor: 2,
      };
    }

    case 11: {
      const tokenKinds = new Map<string, { token: string; cis: string; kind: number }>();
      const addToken = (token: string, cis: string, kindBit: number) => {
        const tk = `${token}\x1f${cis}`;
        const prev = tokenKinds.get(tk);
        if (prev) prev.kind |= kindBit;
        else tokenKinds.set(tk, { token, cis, kind: kindBit });
      };
      const addTextTokens = (raw: string, cis: string, kindBit: number) => {
        const norm = normalizeText(raw);
        if (!norm) return;
        for (const t of norm.split(' ')) {
          if (/^\d+$/.test(t)) addToken(`=n:${t}`, cis, kindBit);
          else if (t.length >= 2) addToken(t, cis, kindBit);
        }
        for (const m of norm.matchAll(/\b\d{1,3}(?: \d{3})+\b/g)) {
          addToken(`=n:${m[0].replace(/ /g, '')}`, cis, kindBit);
        }
      };
      for (const s of (await loadSource('specialites')).rows) {
        addTextTokens(s.denomination, s.cis, 1);
        for (const d of extractDosages(s.denomination).dosages) {
          addToken(dosageIndexToken(d), s.cis, 4);
        }
      }
      for (const c of (await loadSource('compositions')).rows) {
        if (!validCisSet.has(c.cis)) continue;
        addTextTokens(c.denominationSubstance, c.cis, 2);
      }
      const rows: TableRowDef[] = Array.from(tokenKinds.values()).map((entry) => ({
        pkValues: [entry.token, entry.cis],
        pkKey: `${entry.token}\x1f${entry.cis}`,
        hash: sha256NodeText(`${entry.token}|${entry.cis}|${entry.kind}`).slice(0, 32),
        insertValues: [entry.token, entry.cis, entry.kind],
        cisForChange: null,
        entityId: `${entry.token}:${entry.cis}`,
        officialDate: null,
        changeSummary: {},
      }));
      return {
        table: 'search_tokens',
        entityType: 'search_token',
        pkCols: ['token', 'cis'],
        insertCols: ['token', 'cis', 'kind'],
        rows,
        writeFactor: 1,
      };
    }

    case 12: {
      const avisMap = new Map<string, { cis: string; codeDossierHas: string; smr: string[]; asmr: string[]; lastDate: string | null }>();
      for (const s of (await loadSource('has_smr')).rows) {
        const k = `${s.cis}\x1f${s.codeDossierHas}`;
        const entry = avisMap.get(k) ?? { cis: s.cis, codeDossierHas: s.codeDossierHas, smr: [], asmr: [], lastDate: null };
        if (s.valeur) entry.smr.push(s.valeur);
        if (s.dateAvis && (!entry.lastDate || s.dateAvis > entry.lastDate)) entry.lastDate = s.dateAvis;
        avisMap.set(k, entry);
      }
      for (const a of (await loadSource('has_asmr')).rows) {
        const k = `${a.cis}\x1f${a.codeDossierHas}`;
        const entry = avisMap.get(k) ?? { cis: a.cis, codeDossierHas: a.codeDossierHas, smr: [], asmr: [], lastDate: null };
        if (a.valeur) entry.asmr.push(a.valeur);
        if (a.dateAvis && (!entry.lastDate || a.dateAvis > entry.lastDate)) entry.lastDate = a.dateAvis;
        avisMap.set(k, entry);
      }
      const seen = new Set<string>();
      const rows: TableRowDef[] = [];
      for (const a of avisMap.values()) {
        const lastDate = a.lastDate ?? '';
        for (const [kind, vals] of [['smr', a.smr], ['asmr', a.asmr]] as const) {
          for (const rawVal of vals) {
            const levelNorm = normalizeText(rawVal);
            if (!levelNorm) continue;
            const pkKey = `${kind}\x1f${levelNorm}\x1f${lastDate}\x1f${a.cis}\x1f${a.codeDossierHas}`;
            if (seen.has(pkKey)) continue;
            seen.add(pkKey);
            rows.push({
              pkValues: [kind, levelNorm, lastDate, a.cis, a.codeDossierHas],
              pkKey,
              hash: '1',
              insertValues: [kind, levelNorm, lastDate, a.cis, a.codeDossierHas],
              cisForChange: null,
              entityId: `${kind}:${levelNorm}:${a.cis}:${a.codeDossierHas}`,
              officialDate: null,
              changeSummary: {},
            });
          }
        }
      }
      return {
        table: 'avis_has_levels',
        entityType: 'avis_has_level',
        pkCols: ['kind', 'level_norm', 'last_date_avis', 'cis', 'code_dossier_has'],
        insertCols: ['kind', 'level_norm', 'last_date_avis', 'cis', 'code_dossier_has'],
        rows,
        writeFactor: 1,
      };
    }

    default:
      throw new Error(`Index de table invalide : ${index}`);
  }
}

/** Collecte les 11 fichiers bruts un par un vers R2 sans conserver les buffers en RAM. */
async function collectFiles(
  options: SyncOptions,
  now: Date
): Promise<{ snapshot: SnapshotPayload; filesChecked: number }> {
  const sources: SourceFileMetadata[] = [];
  const fetchedAt = now.toISOString();

  if (options.mode === 'replay') {
    const rawDir = options.localRawDir ?? '.bdpm-data/raw';
    for (const spec of BDPM_SOURCES) {
      const buf = await readFile(join(rawDir, spec.filename));
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const sha256 = sha256NodeBytes(bytes);
      const r2Key = `raw/sha256/${sha256}.bin`;
      if (!(await options.storage.exists(r2Key))) {
        await options.storage.put(r2Key, bytes, 'application/octet-stream');
      }
      sources.push({
        sourceId: spec.id,
        filename: spec.filename,
        remoteFilename: spec.filename,
        url: spec.defaultUrl,
        officialDate: null,
        fetchedAt,
        sha256,
        sizeBytes: bytes.byteLength,
        r2Key,
        encoding: 'utf-8',
        readLines: 0,
        emptyLines: 0,
        duplicateLines: 0,
        rejectedLines: 0,
        parsedRows: 0,
        parserVersion: PARSER_VERSION,
      });
    }
    return {
      snapshot: { pageDate: null, collectedAt: fetchedAt, sources, unknownResources: [], missingSources: [] },
      filesChecked: BDPM_SOURCES.length,
    };
  }

  // Mode en ligne : découvre la page /telechargement
  const pageResult = await safeFetchBdpm(BDPM_DOWNLOAD_PAGE_URL, { fetchImpl: options.fetchImpl });
  const pageHtml = new TextDecoder('utf-8').decode(pageResult.bytes);
  const discovery = parseDownloadPageHtml(pageHtml, fetchedAt);

  const activeRelease = await options.db.query<{ manifest_json: string }>(
    `SELECT r.manifest_json
     FROM active_pointer p
     JOIN releases r ON r.rev = p.active_rev
     WHERE p.id = 1`
  );
  const prevSources = new Map<BdpmSourceId, SourceFileMetadata>();
  if (activeRelease[0]?.manifest_json) {
    try {
      const prev = JSON.parse(activeRelease[0].manifest_json) as { sources?: SourceFileMetadata[] };
      for (const s of prev.sources ?? []) prevSources.set(s.sourceId, s);
    } catch {
      // ignore malformed previous manifest
    }
  }

  const syncStateRow = await options.db.query<{ last_static_revalidate_at: string | null }>(
    'SELECT last_static_revalidate_at FROM sync_state WHERE id = 1'
  );
  const lastReval = syncStateRow[0]?.last_static_revalidate_at
    ? Date.parse(syncStateRow[0].last_static_revalidate_at)
    : 0;
  const revalInterval = options.staticRevalidateIntervalMs ?? 86_400_000;
  const mustRevalidateStatics = now.getTime() - lastReval >= revalInterval;

  for (const spec of BDPM_SOURCES) {
    const discovered = discovery.known.find((k) => k.sourceId === spec.id);
    if (!discovered) {
      throw new Error(`Ressource officielle manquante sur /telechargement : ${spec.filename}`);
    }

    const prev = prevSources.get(spec.id);
    const canReuseStatic =
      !spec.dynamic &&
      !mustRevalidateStatics &&
      prev &&
      prev.officialDate !== null &&
      prev.officialDate === discovered.officialDate &&
      (await options.storage.exists(prev.r2Key));

    if (canReuseStatic && prev) {
      sources.push({ ...prev, fetchedAt });
      continue;
    }

    const res = await safeFetchBdpm(discovered.url, { fetchImpl: options.fetchImpl });
    const sha256 = sha256NodeBytes(res.bytes);
    const r2Key = `raw/sha256/${sha256}.bin`;
    if (!(await options.storage.exists(r2Key))) {
      await options.storage.put(r2Key, res.bytes, 'application/octet-stream');
    }
    sources.push({
      sourceId: spec.id,
      filename: spec.filename,
      remoteFilename: extractFilenameFromDisposition(res.contentDisposition) ?? spec.filename,
      url: res.finalUrl,
      officialDate: discovered.officialDate ?? discovery.pageDate,
      fetchedAt,
      sha256,
      sizeBytes: res.bytes.byteLength,
      r2Key,
      encoding: 'utf-8',
      readLines: 0,
      emptyLines: 0,
      duplicateLines: 0,
      rejectedLines: 0,
      parsedRows: 0,
      parserVersion: PARSER_VERSION,
    });
  }

  return {
    snapshot: {
      pageDate: discovery.pageDate,
      revalidatedStatics: mustRevalidateStatics,
      collectedAt: fetchedAt,
      sources,
      unknownResources: discovery.unknownResources,
      missingSources: discovery.missingSources,
    },
    filesChecked: BDPM_SOURCES.length,
  };
}

/** Valide les 11 fichiers un par un sans jamais garder les 164k lignes en RAM. */
async function validateStreaming(
  snapshot: SnapshotPayload,
  loadSource: SourceLoader,
  previousCounts: Record<string, number> | null,
  allowSmallFixture: boolean
): Promise<{
  ok: boolean;
  anomalies: ValidationAnomaly[];
  counts: Record<string, number>;
  enrichedSources: SourceFileMetadata[];
  validCisSet: Set<string>;
}> {
  const anomalies: ValidationAnomaly[] = [];
  const counts: Record<string, number> = {};
  const enrichedSources: SourceFileMetadata[] = [];
  const validCisSet = new Set<string>();
  const evalDossiers = new Set<string>();
  const avisPairs = new Set<string>();
  const hasLinkDossiers = new Set<string>();

  const metaById = new Map(snapshot.sources.map((s) => [s.sourceId, s]));

  // Commence toujours par `specialites` pour bâtir validCisSet (~1 Mio).
  for (const spec of BDPM_SOURCES) {
    const meta = metaById.get(spec.id);
    if (!meta) throw new Error(`Source manquante dans le snapshot : ${spec.id}`);
    const report = await loadSource(spec.id);
    counts[spec.id] = report.parsedRows;

    if (spec.id === 'specialites') {
      for (const row of (report as ParsedDataset['specialites']).rows) {
        validCisSet.add(row.cis);
      }
    } else if (spec.id === 'has_smr' || spec.id === 'has_asmr') {
      for (const row of (report as ParsedDataset['has_smr']).rows) {
        evalDossiers.add(row.codeDossierHas);
        avisPairs.add(`${row.cis}\x1f${row.codeDossierHas}`);
      }
    } else if (spec.id === 'has_liens') {
      for (const row of (report as ParsedDataset['has_liens']).rows) {
        hasLinkDossiers.add(row.codeDossierHas);
      }
    }

    if (report.readLines > 0 && report.rejectedLines / report.readLines > 0.02) {
      anomalies.push({
        severity: 'blocking',
        sourceId: spec.id,
        code: 'HIGH_REJECT_RATE',
        message: `Taux de lignes rejetées trop élevé (${report.rejectedLines}/${report.readLines})`,
        count: report.rejectedLines,
      });
    }
    if (!allowSmallFixture) {
      const minRows = MINIMUM_EXPECTED_ROWS[spec.id];
      if (minRows !== undefined && report.parsedRows < minRows) {
        anomalies.push({
          severity: 'blocking',
          sourceId: spec.id,
          code: 'TRUNCATED_FILE',
          message: `Volume insuffisant (${report.parsedRows} < ${minRows}) — fichier probablement tronqué`,
          count: report.parsedRows,
        });
      }
    }
    if (previousCounts && previousCounts[spec.id] && previousCounts[spec.id]! >= 100) {
      const prev = previousCounts[spec.id]!;
      const deltaRatio = (report.parsedRows - prev) / prev;
      if (spec.id !== 'disponibilites' && spec.id !== 'infos_importantes' && deltaRatio < -0.2) {
        anomalies.push({
          severity: 'blocking',
          sourceId: spec.id,
          code: 'VOLUME_DROP',
          message: `Chute de volume de ${Math.round(deltaRatio * 100)} % (${prev} -> ${report.parsedRows})`,
          count: report.parsedRows,
        });
      }
    }
    if (report.emptyLines > 0) {
      anomalies.push({ severity: 'documented', sourceId: spec.id, code: 'EMPTY_LINES', message: `${report.emptyLines} ligne(s) vide(s) ignorée(s)`, count: report.emptyLines });
    }
    if (report.duplicateLines > 0) {
      anomalies.push({ severity: 'documented', sourceId: spec.id, code: 'DUPLICATE_LINES', message: `${report.duplicateLines} doublon(s) exact(s) dédupliqué(s)`, count: report.duplicateLines });
    }
    if (report.warnings.length > 0 && report.rejectedLines > 0) {
      anomalies.push({ severity: 'warning', sourceId: spec.id, code: 'REJECTED_LINES', message: `${report.rejectedLines} ligne(s) rejetée(s)`, count: report.rejectedLines });
    }

    if (
      spec.id === 'presentations' || spec.id === 'has_smr' || spec.id === 'has_asmr' ||
      spec.id === 'generiques' || spec.id === 'disponibilites' || spec.id === 'mitm' ||
      spec.id === 'infos_importantes'
    ) {
      const orphans = new Set<string>();
      for (const row of report.rows as Array<{ cis: string }>) {
        if (!validCisSet.has(row.cis)) orphans.add(row.cis);
      }
      if (orphans.size > 0) {
        anomalies.push({
          severity: 'documented',
          sourceId: spec.id,
          code: 'ORPHAN_CIS',
          message: `${orphans.size} CIS absents de CIS_bdpm.txt (conservés avec orphanCis=true)`,
          count: orphans.size,
        });
      }
    }

    enrichedSources.push({
      ...meta,
      encoding: report.encoding,
      readLines: report.readLines,
      emptyLines: report.emptyLines,
      duplicateLines: report.duplicateLines,
      rejectedLines: report.rejectedLines,
      parsedRows: report.parsedRows,
    });
  }

  counts.avis_has = avisPairs.size;

  let orphanDossierCount = 0;
  for (const d of hasLinkDossiers) {
    if (!evalDossiers.has(d)) orphanDossierCount++;
  }
  if (orphanDossierCount > 0) {
    anomalies.push({
      severity: 'documented',
      sourceId: 'has_liens',
      code: 'ORPHAN_HAS_DOSSIERS',
      message: `${orphanDossierCount} dossier(s) HAS sans évaluation SMR/ASMR associée (conservés)`,
      count: orphanDossierCount,
    });
  }

  if (snapshot.unknownResources.length > 0) {
    anomalies.push({
      severity: 'warning',
      sourceId: 'discovery',
      code: 'UNKNOWN_RESOURCES',
      message: `${snapshot.unknownResources.length} ressource(s) nouvelle(s) détectée(s) et non importée(s) automatiquement`,
      count: snapshot.unknownResources.length,
    });
  }

  return {
    ok: !anomalies.some((a) => a.severity === 'blocking'),
    anomalies,
    counts,
    enrichedSources,
    validCisSet,
  };
}

export async function runSync(options: SyncOptions): Promise<SyncResult> {
  const nowFn = options.now ?? (() => new Date());
  const startDate = nowFn();
  const startMs = startDate.getTime();
  const runId = randomUUID();
  const day = utcDay(startDate);
  const dailyWriteBudget = options.dailyWriteBudget ?? 85_000;
  const dailyReadBudget = options.dailyReadBudget ?? 4_000_000;
  const maxRunDurationMs = options.maxRunDurationMs ?? 150_000;
  const lockTtlMs = options.lockTtlMs ?? 300_000;
  const batchSize = options.batchSize ?? 150;

  options.db.resetMetrics();

  const gotLock = await acquireLock(options.db, runId, startDate, lockTtlMs);
  if (!gotLock) {
    return {
      runId,
      status: 'locked',
      rev: null,
      rowsWritten: 0,
      rowsRead: 0,
      filesChecked: 0,
      filesChanged: 0,
      anomalies: [],
      message: 'Un autre cycle de synchronisation détient déjà le verrou actif.',
    };
  }

  await options.db.execute(
    `INSERT INTO sync_runs (run_id, mode, status, started_at) VALUES (?, ?, 'running', ?)`,
    [runId, options.mode, startDate.toISOString()]
  );
  await options.db.execute(
    `UPDATE sync_state SET last_attempt_at = ?, last_attempt_status = 'running', updated_at = ? WHERE id = 1`,
    [startDate.toISOString(), startDate.toISOString()]
  );

  try {
    const progressRows = await options.db.query<{
      job_id: string;
      target_rev: number;
      snapshot_json: string;
      cursor_json: string;
    }>(
      `SELECT job_id, target_rev, snapshot_json, cursor_json
       FROM sync_progress WHERE status = 'in_progress' ORDER BY started_at ASC LIMIT 1`
    );

    const activePtrRows = await options.db.query<{ active_rev: number | null; previous_rev: number | null }>(
      'SELECT active_rev, previous_rev FROM active_pointer WHERE id = 1'
    );
    const activeRev = activePtrRows[0]?.active_rev ?? null;

    let jobId: string;
    let targetRev: number;
    let snapshot: SnapshotPayload;
    let cursor: CursorState;
    let filesChecked = 0;
    let resumedFromCursor = false;

    if (progressRows[0]) {
      resumedFromCursor = true;
      jobId = progressRows[0].job_id;
      targetRev = progressRows[0].target_rev;
      snapshot = JSON.parse(progressRows[0].snapshot_json) as SnapshotPayload;
      cursor = JSON.parse(progressRows[0].cursor_json) as CursorState;
      filesChecked = snapshot.sources.length;
    } else {
      const collected = await collectFiles(options, startDate);
      snapshot = collected.snapshot;
      filesChecked = collected.filesChecked;

      if (activeRev !== null && !options.forceReprocess) {
        const activeRel = await options.db.query<{ manifest_json: string; parser_version: string }>(
          'SELECT manifest_json, parser_version FROM releases WHERE rev = ?',
          [activeRev]
        );
        if (activeRel[0] && activeRel[0].parser_version === PARSER_VERSION) {
          const prevManifest = JSON.parse(activeRel[0].manifest_json) as { sources: SourceFileMetadata[] };
          const prevMap = new Map(prevManifest.sources.map((s) => [s.sourceId, s.sha256]));
          const allSame = snapshot.sources.every((s) => prevMap.get(s.sourceId) === s.sha256);
          if (allSame) {
            const finishIso = nowFn().toISOString();
            const m = options.db.getMetrics();
            await addDailyUsage(options.db, day, m.rowsWritten, m.rowsRead, finishIso);
            await options.db.execute(
              `UPDATE sync_state
               SET last_attempt_status = 'no_change',
                   last_attempt_error = NULL,
                   last_success_at = ?,
                   last_static_revalidate_at = COALESCE(?, last_static_revalidate_at),
                   consecutive_failures = 0,
                   updated_at = ?
               WHERE id = 1`,
              [finishIso, snapshot.revalidatedStatics ? snapshot.collectedAt : null, finishIso]
            );
            await options.db.execute(
              `UPDATE sync_runs
               SET status = 'no_change', rev = ?, finished_at = ?, rows_written = ?, rows_read = ?,
                   files_checked = ?, files_changed = 0
               WHERE run_id = ?`,
              [activeRev, finishIso, m.rowsWritten, m.rowsRead, filesChecked, runId]
            );
            return {
              runId,
              status: 'no_change',
              rev: activeRev,
              rowsWritten: m.rowsWritten,
              rowsRead: m.rowsRead,
              filesChecked,
              filesChanged: 0,
              anomalies: [],
              message: `Aucun changement détecté (empreintes SHA-256 identiques à la révision ${activeRev}).`,
            };
          }
        }
      }

      const maxRevRow = await options.db.query<{ max_rev: number | null }>('SELECT MAX(rev) AS max_rev FROM releases');
      targetRev = (maxRevRow[0]?.max_rev ?? 0) + 1;
      jobId = randomUUID();
      cursor = { tableIndex: 0, phase: 'close', rowOffset: 0, filesChanged: 0 };
    }

    const loadSource = createSourceLoader(options.storage, snapshot);

    let previousCounts: Record<string, number> | null = null;
    if (activeRev !== null) {
      const prevRel = await options.db.query<{ counts_json: string }>('SELECT counts_json FROM releases WHERE rev = ?', [activeRev]);
      if (prevRel[0]?.counts_json) {
        previousCounts = JSON.parse(prevRel[0].counts_json) as Record<string, number>;
      }
    }

    // Validation en flux (1 fichier en RAM à la fois)
    const validation = await validateStreaming(
      snapshot,
      loadSource,
      previousCounts,
      options.allowSmallFixture ?? false
    );
    if (!validation.ok) {
      const msg = validation.anomalies
        .filter((a) => a.severity === 'blocking')
        .map((a) => `${a.sourceId}: ${a.message}`)
        .join(' | ');
      throw new Error(`Validation bloquante échouée : ${msg}`);
    }

    // Un instantané rejeté ne doit pas bloquer les collectes suivantes.
    if (!resumedFromCursor) {
      await options.db.execute(
        `INSERT INTO sync_progress (job_id, target_rev, mode, snapshot_json, cursor_json, status, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'in_progress', ?, ?)`,
        [jobId, targetRev, options.mode, JSON.stringify(snapshot), JSON.stringify(cursor), startDate.toISOString(), startDate.toISOString()]
      );
    }
    const { enrichedSources, validCisSet } = validation;

    let filesChanged = enrichedSources.length;
    if (activeRev !== null) {
      const prevRel = await options.db.query<{ manifest_json: string }>('SELECT manifest_json FROM releases WHERE rev = ?', [activeRev]);
      if (prevRel[0]?.manifest_json) {
        const prevManifest = JSON.parse(prevRel[0].manifest_json) as { sources: SourceFileMetadata[] };
        const prevMap = new Map(prevManifest.sources.map((s) => [s.sourceId, s.sha256]));
        filesChanged = enrichedSources.filter((s) => prevMap.get(s.sourceId) !== s.sha256).length;
      }
    }

    const officialDateBySource = new Map<BdpmSourceId, string | null>(
      enrichedSources.map((s) => [s.sourceId, s.officialDate])
    );
    const officialDates = Object.fromEntries(officialDateBySource.entries());

    await options.db.execute(
      `INSERT OR IGNORE INTO releases
       (rev, status, parser_version, manifest_json, source_dates_json, counts_json, anomalies_json, created_at)
       VALUES (?, 'staging', ?, ?, ?, ?, ?, ?)`,
      [
        targetRev,
        PARSER_VERSION,
        JSON.stringify({ sources: enrichedSources, pageDate: snapshot.pageDate, collectedAt: snapshot.collectedAt }),
        JSON.stringify(officialDates),
        JSON.stringify(validation.counts),
        JSON.stringify(validation.anomalies),
        startDate.toISOString(),
      ]
    );

    const baseUsage = await getDailyUsage(options.db, day);

    for (let tIdx = cursor.tableIndex; tIdx < TABLE_PLAN_COUNT; tIdx++) {
      const plan = await buildTablePlanAt(tIdx, loadSource, validCisSet, officialDateBySource);
      const changesToLog: ChangeEntry[] = [];
      const trackChanges = activeRev !== null && filesChanged > 0 && !['search_term', 'search_token', 'voie', 'avis_has_level'].includes(plan.entityType);
      const hasCis = plan.insertCols.includes('cis');
      const selectCols = [...new Set([...plan.pkCols, 'content_hash', 'valid_to_rev', ...(trackChanges && hasCis ? ['cis'] : [])])].join(', ') +
        (trackChanges && plan.removedSql
          ? `, ${plan.removedSql.entityId} AS _entity_id, ${plan.removedSql.summary} AS _summary` : '');

      // Lecture paginée par rowid pour ne jamais dépasser la taille de réponse HTTP D1
      // (notamment pour search_tokens ~220k lignes lors des révisions >= 2).
      const activeMap = new Map<string, { hash: string; pkValues: SqlParam[]; closed: boolean; cis: string | null; entityId: string; summary: string }>();
      let lastRowId = 0;
      const PAGE_SIZE = 10_000;
      while (true) {
        const chunk = await options.db.query<Record<string, SqlParam>>(
          `SELECT rowid AS _rid, ${selectCols} FROM ${plan.table}
           WHERE (valid_to_rev IS NULL OR valid_to_rev = ?) AND valid_from_rev < ? AND rowid > ?
           ORDER BY rowid ASC LIMIT ?`,
          [targetRev, targetRev, lastRowId, PAGE_SIZE]
        );
        if (chunk.length === 0) break;
        for (const r of chunk) {
          const pkVals = plan.pkCols.map((c) => r[c] ?? null);
          activeMap.set(pkVals.join('\x1f'), {
            hash: String(r.content_hash ?? ''), pkValues: pkVals,
            closed: r.valid_to_rev !== null, cis: r.cis == null ? null : String(r.cis),
            entityId: String(r._entity_id ?? pkVals.join(':')), summary: String(r._summary ?? '{}'),
          });
          lastRowId = Number(r._rid ?? lastRowId);
        }
        if (chunk.length < PAGE_SIZE) break;
      }

      // toInsert est 100 % déterministe vis-à-vis de snapshot + activeMap :
      // on ne filtre pas les lignes déjà stagées, car cursor.rowOffset reprend
      // exactement à l'indice suivant et INSERT OR IGNORE garantit l'idempotence.
      const targetMap = new Map<string, TableRowDef>();
      const toInsert: TableRowDef[] = [];
      for (const row of plan.rows) {
        targetMap.set(row.pkKey, row);
        const existing = activeMap.get(row.pkKey);
        if (existing && existing.hash === row.hash) continue;
        toInsert.push(row);
        if (trackChanges) {
          changesToLog.push({
            entityType: plan.entityType,
            entityId: row.entityId,
            cis: row.cisForChange,
            changeType: existing ? 'updated' : 'added',
            dateOfficielle: row.officialDate,
            summary: row.changeSummary,
          });
        }
      }

      const toClose: SqlParam[][] = [];
      for (const [pkKey, existing] of activeMap.entries()) {
        const target = targetMap.get(pkKey);
        if (!target || target.hash !== existing.hash) {
          if (!existing.closed) toClose.push(existing.pkValues);
          if (!target && trackChanges) {
            changesToLog.push({
              entityType: plan.entityType,
              entityId: existing.entityId,
              cis: existing.cis,
              changeType: 'removed',
              dateOfficielle: null,
              summary: JSON.parse(existing.summary) as Record<string, unknown>,
            });
          }
        }
      }

      const wherePk = plan.pkCols.map((c) => `${c} = ?`).join(' AND ');
      const startPhase = tIdx === cursor.tableIndex ? cursor.phase : 'close';
      const startOffset = tIdx === cursor.tableIndex ? cursor.rowOffset : 0;

      // Garder les anciennes lignes fermées pour le diff, mais ne fermer que celles encore ouvertes.
      if (startPhase === 'close') {
        for (let off = 0; off < toClose.length; off += batchSize) {
          const metricsNow = options.db.getMetrics();
          const estNext = Math.min(batchSize, toClose.length - off);
          const pausedReason = checkLimits({
            startMs,
            nowMs: nowFn().getTime(),
            maxRunDurationMs,
            projectedWrites: baseUsage.written + metricsNow.rowsWritten + estNext,
            writeBudget: dailyWriteBudget,
            currentReads: baseUsage.read + metricsNow.rowsRead,
            readBudget: dailyReadBudget,
          });
          if (pausedReason) {
            return await pauseAndSave({
              options, runId, day, jobId, targetRev, snapshot,
              cursor: { tableIndex: tIdx, phase: 'close', rowOffset: 0, filesChanged },
              pausedReason, filesChecked, filesChanged, anomalies: validation.anomalies,
              nowIso: nowFn().toISOString(),
            });
          }

          const slice = toClose.slice(off, off + batchSize);
          if (plan.pkCols.length === 1) {
            const pkCol = plan.pkCols[0]!;
            const keys = slice.map((pkVals) => pkVals[0]);
            await options.db.execute(
              `UPDATE ${plan.table} SET valid_to_rev = ? WHERE ${pkCol} IN (SELECT value FROM json_each(?)) AND valid_to_rev IS NULL AND valid_from_rev < ?`,
              [targetRev, JSON.stringify(keys), targetRev]
            );
          } else {
            await options.db.batch(
              slice.map((pkVals) => ({
                sql: `UPDATE ${plan.table} SET valid_to_rev = ? WHERE ${wherePk} AND valid_to_rev IS NULL AND valid_from_rev < ?`,
                params: [targetRev, ...pkVals, targetRev],
              }))
            );
          }
        }
      }

      const insertOffset = tIdx === cursor.tableIndex && startPhase === 'insert' ? startOffset : 0;
      const allCols = [...plan.insertCols, 'valid_from_rev', 'valid_to_rev', 'content_hash'];
      const placeholders = allCols.map(() => '?').join(', ');
      const insertSql = `INSERT OR IGNORE INTO ${plan.table} (${allCols.join(', ')}) VALUES (${placeholders})`;

      let insertBatchCount = 0;
      for (let off = insertOffset; off < toInsert.length; off += batchSize) {
        const metricsNow = options.db.getMetrics();
        const estNext = Math.min(batchSize, toInsert.length - off) * plan.writeFactor;
        const pausedReason = checkLimits({
          startMs,
          nowMs: nowFn().getTime(),
          maxRunDurationMs,
          projectedWrites: baseUsage.written + metricsNow.rowsWritten + estNext,
          writeBudget: dailyWriteBudget,
          currentReads: baseUsage.read + metricsNow.rowsRead,
          readBudget: dailyReadBudget,
        });
        if (pausedReason) {
          return await pauseAndSave({
            options, runId, day, jobId, targetRev, snapshot,
            cursor: { tableIndex: tIdx, phase: 'insert', rowOffset: off, filesChanged },
            pausedReason, filesChecked, filesChanged, anomalies: validation.anomalies,
            nowIso: nowFn().toISOString(),
          });
        }

        const slice = toInsert.slice(off, off + batchSize);
        await options.db.batch(
          slice.map((row) => ({
            sql: insertSql,
            params: [...row.insertValues, targetRev, null, row.hash],
          }))
        );
        insertBatchCount++;
        if (insertBatchCount % 20 === 0) {
          await options.db.execute(
            'UPDATE sync_progress SET cursor_json = ?, updated_at = ? WHERE job_id = ?',
            [JSON.stringify({ tableIndex: tIdx, phase: 'insert', rowOffset: off + slice.length, filesChanged }), nowFn().toISOString(), jobId]
          );
        }
      }

      // Journaliser avant d’avancer le curseur. La révision reste invisible aux
      // lecteurs jusqu’à la bascule. Le compteur protège aussi les retries HTTP.
      if (changesToLog.length) {
        const [staged] = await options.db.query<{ n: number }>(
          'SELECT COUNT(*) AS n FROM changes WHERE rev = ? AND entity_type = ?',
          [targetRev, plan.entityType]
        );
        for (let off = staged?.n ?? 0; off < changesToLog.length; off += batchSize) {
          const chunk = changesToLog.slice(off, off + batchSize);
          const metrics = options.db.getMetrics();
          const pausedReason = checkLimits({
            startMs, nowMs: nowFn().getTime(), maxRunDurationMs,
            projectedWrites: baseUsage.written + metrics.rowsWritten + chunk.length * 3,
            writeBudget: dailyWriteBudget,
            currentReads: baseUsage.read + metrics.rowsRead, readBudget: dailyReadBudget,
          });
          if (pausedReason) {
            return await pauseAndSave({
              options, runId, day, jobId, targetRev, snapshot,
              cursor: { tableIndex: tIdx, phase: 'insert', rowOffset: toInsert.length, filesChanged },
              pausedReason, filesChecked, filesChanged, anomalies: validation.anomalies,
              nowIso: nowFn().toISOString(),
            });
          }
          await options.db.execute(
            `INSERT INTO changes (rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json)
             SELECT ?, ?, value ->> '$.entityId', value ->> '$.cis', value ->> '$.changeType',
                    value ->> '$.dateOfficielle', ?, value -> '$.summary'
             FROM json_each(?)
             WHERE (SELECT COUNT(*) FROM changes WHERE rev = ? AND entity_type = ?) = ?`,
            [targetRev, plan.entityType, snapshot.collectedAt, JSON.stringify(chunk), targetRev, plan.entityType, off]
          );
        }
      }

      cursor = { tableIndex: tIdx + 1, phase: 'close', rowOffset: 0, filesChanged };
      await options.db.execute(
        'UPDATE sync_progress SET cursor_json = ?, updated_at = ? WHERE job_id = ?',
        [JSON.stringify(cursor), nowFn().toISOString(), jobId]
      );
    }

    // Si plus de la moitié du temps d'exécution a déjà été consommée sur la dernière table,
    // on met en pause proprement pour laisser au run suivant un créneau complet pour les exports R2 + publication.
    if (!options.skipExports && nowFn().getTime() - startMs > maxRunDurationMs / 2) {
      return await pauseAndSave({
        options,
        runId,
        day,
        jobId,
        targetRev,
        snapshot,
        cursor: { tableIndex: TABLE_PLAN_COUNT, phase: 'insert', rowOffset: 0, filesChanged },
        pausedReason: 'paused_timeout',
        filesChecked,
        filesChanged,
        anomalies: validation.anomalies,
        nowIso: nowFn().toISOString(),
      });
    }

    const publishIso = nowFn().toISOString();
    await generateAndUploadCatalogs({
      rev: targetRev,
      loadSource,
      validCisSet,
      storage: options.storage,
    });

    let exportsResult: GeneratedExports | undefined;
    let exportArtifacts: ExportArtifact[] = [];
    if (!options.skipExports) {
      exportsResult = await generateAndUploadExports({
        rev: targetRev,
        publishedAt: publishIso,
        loadSource,
        sources: enrichedSources,
        expectedCounts: validation.counts,
        storage: options.storage,
      });
      exportArtifacts = exportsResult.artifacts;
    }

    if (activeRev === null) {
      await options.db.execute(
        `INSERT INTO changes (rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json)
         SELECT ?, 'release', ?, NULL, 'added', ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM changes WHERE rev = ?)`,
        [
          targetRev,
          String(targetRev),
          snapshot.pageDate,
          publishIso,
          JSON.stringify({ message: 'Import initial OpenBDPM', counts: validation.counts }), targetRev,
        ]
      );
    }

    await options.storage.put(
      `manifests/rev-${targetRev}.json`,
      new TextEncoder().encode(
        JSON.stringify({
          rev: targetRev,
          publishedAt: publishIso,
          parserVersion: PARSER_VERSION,
          sources: enrichedSources,
          counts: validation.counts,
          anomalies: validation.anomalies,
          exports: exportArtifacts,
        }, null, 2)
      ),
      'application/json'
    );

    await options.db.execute(
      `UPDATE releases SET status = 'published', published_at = ?, exports_json = ? WHERE rev = ?`,
      [publishIso, JSON.stringify(exportArtifacts), targetRev]
    );
    if (activeRev !== null && activeRev !== targetRev) {
      await options.db.execute(
        `UPDATE releases SET status = 'superseded' WHERE rev = ? AND status = 'published'`,
        [activeRev]
      );
    }

    await options.db.execute(
      `UPDATE active_pointer SET previous_rev = active_rev, active_rev = ?, updated_at = ? WHERE id = 1 AND active_rev IS NOT ?`,
      [targetRev, publishIso, targetRev]
    );

    await options.db.execute(
      `UPDATE sync_progress SET status = 'completed', completed_at = ?, updated_at = ? WHERE job_id = ?`,
      [publishIso, publishIso, jobId]
    );

    try {
      await cleanupOldRevisions({
        db: options.db,
        storage: options.storage,
        now: nowFn(),
        startMs,
        maxRunDurationMs,
        baseWritten: baseUsage.written,
        dailyWriteBudget,
      });
    } catch {
      // Un échec de nettoyage non critique sera retenté au cycle suivant.
    }

    const m = options.db.getMetrics();
    await addDailyUsage(options.db, day, m.rowsWritten, m.rowsRead, publishIso);

    await options.db.execute(
      `UPDATE sync_state
       SET last_attempt_status = 'completed',
           last_attempt_error = NULL,
           last_success_at = ?,
           last_published_at = ?,
           last_published_rev = ?,
           last_static_revalidate_at = COALESCE(?, last_static_revalidate_at),
           consecutive_failures = 0,
           updated_at = ?
       WHERE id = 1`,
      [publishIso, publishIso, targetRev, snapshot.revalidatedStatics ? snapshot.collectedAt : null, publishIso]
    );

    await options.db.execute(
      `UPDATE sync_runs
       SET status = 'completed', rev = ?, finished_at = ?, rows_written = ?, rows_read = ?,
           files_checked = ?, files_changed = ?, report_json = ?
       WHERE run_id = ?`,
      [
        targetRev, publishIso, m.rowsWritten, m.rowsRead, filesChecked, filesChanged,
        JSON.stringify({ counts: validation.counts, anomalies: validation.anomalies, resumedFromCursor }),
        runId,
      ]
    );

    return {
      runId,
      status: 'completed',
      rev: targetRev,
      rowsWritten: m.rowsWritten,
      rowsRead: m.rowsRead,
      filesChecked,
      filesChanged,
      anomalies: validation.anomalies,
      exports: exportsResult,
      resumedFromCursor,
      message: `Révision ${targetRev} publiée (${validation.counts.specialites ?? 0} spécialités).`,
    };
  } catch (err) {
    const failIso = nowFn().toISOString();
    const errMsg = err instanceof Error ? err.message : String(err);
    const m = options.db.getMetrics();
    await addDailyUsage(options.db, day, m.rowsWritten, m.rowsRead, failIso);
    await options.db.execute(
      `UPDATE sync_state
       SET last_attempt_status = 'failed',
           last_attempt_error = ?,
           consecutive_failures = consecutive_failures + 1,
           updated_at = ?
       WHERE id = 1`,
      [errMsg.slice(0, 1000), failIso]
    );
    await options.db.execute(
      `UPDATE sync_runs
       SET status = 'failed', finished_at = ?, rows_written = ?, rows_read = ?, error_message = ?
       WHERE run_id = ?`,
      [failIso, m.rowsWritten, m.rowsRead, errMsg.slice(0, 1000), runId]
    );
    return {
      runId,
      status: 'failed',
      rev: null,
      rowsWritten: m.rowsWritten,
      rowsRead: m.rowsRead,
      filesChecked: 0,
      filesChanged: 0,
      anomalies: [],
      message: errMsg,
    };
  } finally {
    await releaseLock(options.db, runId);
  }
}

function checkLimits(params: {
  startMs: number;
  nowMs: number;
  maxRunDurationMs: number;
  projectedWrites: number;
  writeBudget: number;
  currentReads: number;
  readBudget: number;
}): 'paused_budget' | 'paused_timeout' | null {
  if (params.nowMs - params.startMs >= params.maxRunDurationMs) return 'paused_timeout';
  if (params.projectedWrites > params.writeBudget) return 'paused_budget';
  if (params.currentReads > params.readBudget) return 'paused_budget';
  return null;
}

async function pauseAndSave(params: {
  options: SyncOptions;
  runId: string;
  day: string;
  jobId: string;
  targetRev: number;
  snapshot: SnapshotPayload;
  cursor: CursorState;
  pausedReason: 'paused_budget' | 'paused_timeout';
  filesChecked: number;
  filesChanged: number;
  anomalies: ValidationAnomaly[];
  nowIso: string;
}): Promise<SyncResult> {
  const { options, runId, day, jobId, targetRev, cursor, pausedReason, filesChecked, filesChanged, anomalies, nowIso } = params;
  await options.db.execute(
    'UPDATE sync_progress SET cursor_json = ?, updated_at = ? WHERE job_id = ?',
    [JSON.stringify(cursor), nowIso, jobId]
  );
  const m = options.db.getMetrics();
  await addDailyUsage(options.db, day, m.rowsWritten, m.rowsRead, nowIso);
  await options.db.execute(
    `UPDATE sync_state SET last_attempt_status = ?, updated_at = ? WHERE id = 1`,
    [pausedReason, nowIso]
  );
  await options.db.execute(
    `UPDATE sync_runs
     SET status = ?, rev = ?, finished_at = ?, rows_written = ?, rows_read = ?,
         files_checked = ?, files_changed = ?, report_json = ?
     WHERE run_id = ?`,
    [pausedReason, targetRev, nowIso, m.rowsWritten, m.rowsRead, filesChecked, filesChanged, JSON.stringify({ cursor }), runId]
  );
  return {
    runId,
    status: pausedReason,
    rev: targetRev,
    rowsWritten: m.rowsWritten,
    rowsRead: m.rowsRead,
    filesChecked,
    filesChanged,
    anomalies,
    message:
      pausedReason === 'paused_budget'
        ? `Pause propre avant épuisement du budget D1 quotidien (curseur sauvegardé table #${cursor.tableIndex}, offset ${cursor.rowOffset}).`
        : `Pause propre avant délai maximal d’exécution (curseur sauvegardé table #${cursor.tableIndex}, offset ${cursor.rowOffset}).`,
  };
}

const MVCC_TABLES = [
  'medicament_fiches',
  'presentations',
  'medicament_substances',
  'medicament_voies',
  'disponibilites',
  'generiques',
  'avis_has',
  'has_liens_sans_avis',
  'infos_importantes',
  'mitm',
  'search_terms',
  'search_tokens',
  'avis_has_levels',
] as const;

export interface CleanupResult {
  readonly rowsDeleted: number;
  readonly exportsDeleted: number;
  readonly runsDeleted: number;
}

export async function cleanupOldRevisions(params: {
  db: SyncDb;
  storage: ObjectStorage;
  now?: Date;
  startMs?: number;
  maxRunDurationMs?: number;
  baseWritten?: number;
  dailyWriteBudget?: number;
  batchSize?: number;
  runRetentionDays?: number;
}): Promise<CleanupResult> {
  const now = params.now ?? new Date();
  const startMs = params.startMs ?? now.getTime();
  const maxRunDurationMs = params.maxRunDurationMs ?? 30_000;
  const baseWritten = params.baseWritten ?? 0;
  const dailyWriteBudget = params.dailyWriteBudget ?? 85_000;
  const batchSize = params.batchSize ?? 500;
  const runRetentionDays = params.runRetentionDays ?? 90;

  let rowsDeleted = 0;
  let exportsDeleted = 0;
  let runsDeleted = 0;

  const hasBudget = (est: number) =>
    now.getTime() - startMs < maxRunDurationMs &&
    baseWritten + params.db.getMetrics().rowsWritten + est <= dailyWriteBudget;

  const ptrRows = await params.db.query<{ active_rev: number | null; previous_rev: number | null }>(
    'SELECT active_rev, previous_rev FROM active_pointer WHERE id = 1'
  );
  const activeRev = ptrRows[0]?.active_rev ?? null;
  const previousRev = ptrRows[0]?.previous_rev ?? null;

  if (activeRev !== null && previousRev !== null) {
    const minRetainedRev = Math.min(activeRev, previousRev);

    for (const table of MVCC_TABLES) {
      while (hasBudget(batchSize)) {
        const res = await params.db.execute(
          `DELETE FROM ${table}
           WHERE rowid IN (
             SELECT rowid FROM ${table}
             WHERE valid_to_rev IS NOT NULL AND valid_to_rev <= ?
             LIMIT ?
           )`,
          [minRetainedRev, batchSize]
        );
        rowsDeleted += res.changes;
        if (res.changes < batchSize) break;
      }
    }

    const oldReleases = await params.db.query<{ rev: number; exports_json: string | null }>(
      `SELECT rev, exports_json FROM releases
       WHERE status IN ('superseded', 'rolled_back')
         AND rev < ?
         AND ((exports_json IS NOT NULL AND exports_json != '[]') OR rev >= ?)`,
      [minRetainedRev, minRetainedRev - 3]
    );
    for (const rel of oldReleases) {
      let artifacts: ExportArtifact[] = [];
      if (rel.exports_json && rel.exports_json !== '[]') {
        try {
          artifacts = JSON.parse(rel.exports_json) as ExportArtifact[];
        } catch {
          artifacts = [];
        }
        for (const art of artifacts) {
          if (art.r2Key.startsWith('exports/')) {
            await params.storage.delete(art.r2Key);
            exportsDeleted++;
          }
        }
      }
      for (const name of CATALOG_NAMES) {
        try {
          await params.storage.delete(catalogR2Key(rel.rev, name));
        } catch {
          // catalogue déjà supprimé ou absent
        }
      }
      if (rel.exports_json && rel.exports_json !== '[]' && hasBudget(2)) {
        await params.db.execute(`UPDATE releases SET exports_json = '[]' WHERE rev = ?`, [rel.rev]);
      }
    }
  }

  if (hasBudget(batchSize)) {
    const cutoffIso = new Date(now.getTime() - runRetentionDays * 86_400_000).toISOString();
    const res = await params.db.execute(
      `DELETE FROM sync_runs
       WHERE rowid IN (
         SELECT rowid FROM sync_runs WHERE started_at < ? LIMIT ?
       )`,
      [cutoffIso, batchSize]
    );
    runsDeleted += res.changes;
  }

  return { rowsDeleted, exportsDeleted, runsDeleted };
}

export async function rollbackRelease(db: SyncDb, now: Date = new Date()): Promise<{
  ok: boolean;
  activeRev: number | null;
  previousRev: number | null;
  message: string;
}> {
  const rows = await db.query<{ active_rev: number | null; previous_rev: number | null }>(
    'SELECT active_rev, previous_rev FROM active_pointer WHERE id = 1'
  );
  const current = rows[0];
  if (!current || current.previous_rev === null) {
    return {
      ok: false,
      activeRev: current?.active_rev ?? null,
      previousRev: null,
      message: 'Aucune révision précédente disponible pour le rollback.',
    };
  }
  const nowIso = now.toISOString();
  const nextActive = current.previous_rev;
  const oldActive = current.active_rev;

  await db.execute(
    `UPDATE active_pointer SET active_rev = ?, previous_rev = ?, updated_at = ? WHERE id = 1`,
    [nextActive, oldActive, nowIso]
  );
  if (oldActive !== null) {
    await db.execute(`UPDATE releases SET status = 'rolled_back' WHERE rev = ?`, [oldActive]);
  }
  await db.execute(`UPDATE releases SET status = 'published' WHERE rev = ?`, [nextActive]);
  await db.execute(
    `INSERT INTO sync_runs (run_id, mode, status, rev, started_at, finished_at)
     VALUES (?, 'rollback', 'completed', ?, ?, ?)`,
    [randomUUID(), nextActive, nowIso, nowIso]
  );
  return {
    ok: true,
    activeRev: nextActive,
    previousRev: oldActive,
    message: `Rollback effectué : révision active ${oldActive} -> ${nextActive}.`,
  };
}
