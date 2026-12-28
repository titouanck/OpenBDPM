import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseAllBdpmFiles } from '../shared/bdpm-parsers.js';
import {
  BDPM_DOWNLOAD_PAGE_URL,
  BDPM_SOURCES,
  PARSER_VERSION,
  type BdpmSourceId,
} from '../shared/constants.js';
import { sha256Bytes, sha256Hex } from '../shared/hash.js';
import { normalizeText, tokenize } from '../shared/normalize.js';
import type {
  ExportArtifact,
  HasEvaluationEntry,
  MedicamentDetail,
  MedicamentSummary,
  ParsedDataset,
  SourceFileMetadata,
} from '../shared/types.js';
import type { SqlParam, SqlStatement, SyncDb } from './d1-client.js';
import {
  extractFilenameFromDisposition,
  parseDownloadPageHtml,
  safeFetchBdpm,
  type DiscoveredResource,
} from './discovery.js';
import { generateAndUploadExports, type GeneratedExports } from './exports.js';
import type { ObjectStorage } from './storage.js';
import { validateDataset, type ValidationAnomaly } from './validation.js';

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

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function acquireLock(
  db: SyncDb,
  ownerId: string,
  now: Date,
  ttlMs: number
): Promise<boolean> {
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
  const existing = await db.query<{ owner_id: string; expires_at: string }>(
    'SELECT owner_id, expires_at FROM sync_locks WHERE lock_name = ?',
    [LOCK_NAME]
  );
  const current = existing[0];
  if (current && current.expires_at > nowIso && current.owner_id !== ownerId) {
    return false;
  }
  await db.execute(
    `INSERT INTO sync_locks (lock_name, owner_id, acquired_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(lock_name) DO UPDATE SET
       owner_id = excluded.owner_id,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at`,
    [LOCK_NAME, ownerId, nowIso, expiresIso]
  );
  return true;
}

async function releaseLock(db: SyncDb, ownerId: string): Promise<void> {
  await db.execute('DELETE FROM sync_locks WHERE lock_name = ? AND owner_id = ?', [
    LOCK_NAME,
    ownerId,
  ]);
}

async function getDailyUsage(db: SyncDb, day: string): Promise<{ written: number; read: number }> {
  const rows = await db.query<{ rows_written: number; rows_read: number }>(
    'SELECT rows_written, rows_read FROM d1_usage_daily WHERE day = ?',
    [day]
  );
  return {
    written: rows[0]?.rows_written ?? 0,
    read: rows[0]?.rows_read ?? 0,
  };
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
}

/** Construit les 11 tables MVCC à partir du jeu de données parsé. */
function buildTablePlans(
  dataset: ParsedDataset,
  sources: SourceFileMetadata[]
): TableSyncPlan[] {
  const officialDateBySource = new Map<BdpmSourceId, string | null>(
    sources.map((s) => [s.sourceId, s.officialDate])
  );
  const validCisSet = new Set(dataset.specialites.rows.map((r) => r.cis));

  // Regroupements par CIS pour construire les fiches complètes.
  const presByCis = new Map<string, number>();
  for (const p of dataset.presentations.rows) {
    presByCis.set(p.cis, (presByCis.get(p.cis) ?? 0) + 1);
  }

  const compoByCis = new Map<string, typeof dataset.compositions.rows>();
  const subIndexMap = new Map<string, {
    cis: string; codeSubstance: string; nature: string;
    denomination: string; dosageSample: string | null; referenceSample: string | null;
  }>();
  for (const c of dataset.compositions.rows) {
    const list = compoByCis.get(c.cis) ?? [];
    list.push(c);
    compoByCis.set(c.cis, list);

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

  const cpdByCis = new Map<string, string[]>();
  for (const r of dataset.cpd.rows) {
    const list = cpdByCis.get(r.cis) ?? [];
    list.push(r.condition);
    cpdByCis.set(r.cis, list);
  }

  const generByCis = new Map<string, typeof dataset.generiques.rows[number]>();
  for (const r of dataset.generiques.rows) {
    if (!generByCis.has(r.cis)) generByCis.set(r.cis, r);
  }

  const mitmByCis = new Map<string, typeof dataset.mitm.rows[number]>();
  for (const r of dataset.mitm.rows) {
    mitmByCis.set(r.cis, r);
  }

  const ruptureCis = new Set<string>();
  const tensionCis = new Set<string>();
  for (const r of dataset.disponibilites.rows) {
    if (r.codeStatut === '1') ruptureCis.add(r.cis);
    if (r.codeStatut === '2') tensionCis.add(r.cis);
  }

  // Groupement HAS par (cis, codeDossierHas)
  const linksByDossier = new Map<string, string[]>();
  for (const l of dataset.has_liens.rows) {
    const list = linksByDossier.get(l.codeDossierHas) ?? [];
    list.push(l.url);
    linksByDossier.set(l.codeDossierHas, list);
  }

  const avisMap = new Map<string, {
    cis: string;
    codeDossierHas: string;
    smr: HasEvaluationEntry[];
    asmr: HasEvaluationEntry[];
    lastDate: string | null;
  }>();
  const evalDossiers = new Set<string>();

  for (const s of dataset.has_smr.rows) {
    evalDossiers.add(s.codeDossierHas);
    const k = `${s.cis}\x1f${s.codeDossierHas}`;
    const entry = avisMap.get(k) ?? { cis: s.cis, codeDossierHas: s.codeDossierHas, smr: [], asmr: [], lastDate: null };
    entry.smr.push({ motifEvaluation: s.motifEvaluation, dateAvis: s.dateAvis, valeur: s.valeur, libelle: s.libelle });
    if (s.dateAvis && (!entry.lastDate || s.dateAvis > entry.lastDate)) entry.lastDate = s.dateAvis;
    avisMap.set(k, entry);
  }
  for (const a of dataset.has_asmr.rows) {
    evalDossiers.add(a.codeDossierHas);
    const k = `${a.cis}\x1f${a.codeDossierHas}`;
    const entry = avisMap.get(k) ?? { cis: a.cis, codeDossierHas: a.codeDossierHas, smr: [], asmr: [], lastDate: null };
    entry.asmr.push({ motifEvaluation: a.motifEvaluation, dateAvis: a.dateAvis, valeur: a.valeur, libelle: a.libelle });
    if (a.dateAvis && (!entry.lastDate || a.dateAvis > entry.lastDate)) entry.lastDate = a.dateAvis;
    avisMap.set(k, entry);
  }

  // Termes de recherche bornés (>= 3 caractères alpha) + index inversé (token, cis)
  const termTypes = new Map<string, number>(); // bitmask: 1=name, 2=substance
  const tokenKinds = new Map<string, { token: string; cis: string; kind: number }>();
  for (const s of dataset.specialites.rows) {
    for (const t of tokenize(s.denomination)) {
      if (t.length >= 3 && !/^\d+$/.test(t)) {
        termTypes.set(t, (termTypes.get(t) ?? 0) | 1);
        const tk = `${t}\x1f${s.cis}`;
        const prev = tokenKinds.get(tk);
        if (prev) prev.kind |= 1;
        else tokenKinds.set(tk, { token: t, cis: s.cis, kind: 1 });
      }
    }
  }
  for (const c of dataset.compositions.rows) {
    const cisIsValid = validCisSet.has(c.cis);
    for (const t of tokenize(c.denominationSubstance)) {
      if (t.length >= 3 && !/^\d+$/.test(t)) {
        termTypes.set(t, (termTypes.get(t) ?? 0) | 2);
        if (cisIsValid) {
          const tk = `${t}\x1f${c.cis}`;
          const prev = tokenKinds.get(tk);
          if (prev) prev.kind |= 2;
          else tokenKinds.set(tk, { token: t, cis: c.cis, kind: 2 });
        }
      }
    }
  }

  const ficheRows: TableRowDef[] = dataset.specialites.rows.map((s) => {
    const compos = compoByCis.get(s.cis) ?? [];
    const activeSubstances = Array.from(
      new Set(compos.filter((c) => c.nature === 'SA').map((c) => c.denominationSubstance))
    );
    const gen = generByCis.get(s.cis) ?? null;
    const mitm = mitmByCis.get(s.cis) ?? null;
    const cpd = cpdByCis.get(s.cis) ?? [];
    const commercialisee = s.etatCommercialisation.toLowerCase().includes('commercialis') &&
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
      compositions: compos.map((c) => ({
        elementPharmaceutique: c.elementPharmaceutique,
        codeSubstance: c.codeSubstance,
        denominationSubstance: c.denominationSubstance,
        dosage: c.dosage,
        referenceDosage: c.referenceDosage,
        nature: c.nature,
        numeroLiaison: c.numeroLiaison,
      })),
      conditionsPrescriptionDelivrance: cpd,
      groupeGenerique: gen
        ? {
            groupeId: gen.groupeId,
            libelleGroupe: gen.libelleGroupe,
            typeCode: gen.typeCode,
            typeLibelle: gen.typeLibelle,
            ordreTri: gen.ordreTri,
          }
        : null,
      mitm: mitm
        ? {
            codeAtc: mitm.codeAtc,
            titulaire: mitm.titulaire,
            exploitant: mitm.exploitant,
            datePublication: mitm.datePublication,
            urlBdpm: mitm.urlBdpm,
          }
        : null,
    };

    const summaryJson = JSON.stringify(summary);
    const detailJson = JSON.stringify(detail);
    const hash = sha256Hex(detailJson).slice(0, 32);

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
        summaryJson, detailJson,
      ],
      cisForChange: s.cis,
      entityId: s.cis,
      officialDate: officialDateBySource.get('specialites') ?? null,
      changeSummary: { denomination: s.denomination, etatCommercialisation: s.etatCommercialisation },
    };
  });

  const presRows: TableRowDef[] = dataset.presentations.rows.map((p) => {
    const commercialisee =
      p.etatCommercialisation.toLowerCase().includes('déclaration de commercialisation') &&
      !p.etatCommercialisation.toLowerCase().includes('arrêt');
    const remboursee = p.tauxRemboursement.length > 0;
    const tauxJson = JSON.stringify(p.tauxRemboursement);
    const hash = sha256Hex(JSON.stringify(p)).slice(0, 32);
    return {
      pkValues: [p.cip13],
      pkKey: p.cip13,
      hash,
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

  const subRows: TableRowDef[] = Array.from(subIndexMap.values()).map((sub) => {
    const payload = [sub.denomination, sub.dosageSample ?? '', sub.referenceSample ?? ''].join('\x1f');
    return {
      pkValues: [sub.cis, sub.codeSubstance, sub.nature],
      pkKey: `${sub.cis}\x1f${sub.codeSubstance}\x1f${sub.nature}`,
      hash: sha256Hex(payload).slice(0, 32),
      insertValues: [
        sub.cis, sub.codeSubstance, sub.nature, sub.denomination,
        normalizeText(sub.denomination), sub.dosageSample, sub.referenceSample,
        validCisSet.has(sub.cis) ? 0 : 1,
      ],
      cisForChange: sub.cis,
      entityId: `${sub.cis}:${sub.codeSubstance}:${sub.nature}`,
      officialDate: officialDateBySource.get('compositions') ?? null,
      changeSummary: { substance: sub.denomination, nature: sub.nature },
    };
  });

  const voieSeen = new Set<string>();
  const voieRows: TableRowDef[] = [];
  for (const s of dataset.specialites.rows) {
    for (const v of s.voiesAdministration) {
      const vn = normalizeText(v);
      if (!vn) continue;
      const pkKey = `${s.cis}\x1f${vn}`;
      if (voieSeen.has(pkKey)) continue;
      voieSeen.add(pkKey);
      voieRows.push({
        pkValues: [s.cis, vn],
        pkKey,
        hash: sha256Hex(v).slice(0, 32),
        insertValues: [s.cis, vn, v],
        cisForChange: s.cis,
        entityId: `${s.cis}:${vn}`,
        officialDate: officialDateBySource.get('specialites') ?? null,
        changeSummary: { voie: v },
      });
    }
  }

  const dispoRows: TableRowDef[] = dataset.disponibilites.rows.map((d) => ({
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

  const generRows: TableRowDef[] = dataset.generiques.rows.map((g) => ({
    pkValues: [g.groupeId, g.cis, g.typeCode, g.ordreTri],
    pkKey: `${g.groupeId}\x1f${g.cis}\x1f${g.typeCode}\x1f${g.ordreTri}`,
    hash: sha256Hex(JSON.stringify(g)).slice(0, 32),
    insertValues: [
      g.groupeId, g.cis, g.typeCode, g.ordreTri, g.libelleGroupe,
      normalizeText(g.libelleGroupe), g.typeLibelle, validCisSet.has(g.cis) ? 0 : 1,
    ],
    cisForChange: g.cis,
    entityId: `${g.groupeId}:${g.cis}`,
    officialDate: officialDateBySource.get('generiques') ?? null,
    changeSummary: { groupeId: g.groupeId, typeLibelle: g.typeLibelle },
  }));

  const avisRows: TableRowDef[] = Array.from(avisMap.values()).map((a) => {
    const liens = linksByDossier.get(a.codeDossierHas) ?? [];
    const smrJson = JSON.stringify(a.smr);
    const asmrJson = JSON.stringify(a.asmr);
    const liensJson = JSON.stringify(liens);
    return {
      pkValues: [a.cis, a.codeDossierHas],
      pkKey: `${a.cis}\x1f${a.codeDossierHas}`,
      hash: sha256Hex(`${smrJson}|${asmrJson}|${liensJson}`).slice(0, 32),
      insertValues: [
        a.cis, a.codeDossierHas, smrJson, asmrJson, liensJson, a.lastDate,
        validCisSet.has(a.cis) ? 0 : 1,
      ],
      cisForChange: a.cis,
      entityId: `${a.cis}:${a.codeDossierHas}`,
      officialDate: a.lastDate ?? officialDateBySource.get('has_smr') ?? null,
      changeSummary: { codeDossierHas: a.codeDossierHas, nbSmr: a.smr.length, nbAsmr: a.asmr.length },
    };
  });

  const orphanLinksRows: TableRowDef[] = [];
  for (const [dossier, urls] of linksByDossier.entries()) {
    if (evalDossiers.has(dossier)) continue;
    const liensJson = JSON.stringify(urls);
    orphanLinksRows.push({
      pkValues: [dossier],
      pkKey: dossier,
      hash: sha256Hex(liensJson).slice(0, 32),
      insertValues: [dossier, liensJson],
      cisForChange: null,
      entityId: dossier,
      officialDate: officialDateBySource.get('has_liens') ?? null,
      changeSummary: { codeDossierHas: dossier, nbLiens: urls.length },
    });
  }

  const infoRows: TableRowDef[] = dataset.infos_importantes.rows.map((info) => ({
    pkValues: [info.rowKey],
    pkKey: info.rowKey,
    hash: info.rowKey,
    insertValues: [
      info.rowKey, info.cis, info.dateDebut, info.dateFin, info.texteBrut,
      JSON.stringify(info.liens), validCisSet.has(info.cis) ? 0 : 1,
    ],
    cisForChange: info.cis,
    entityId: info.rowKey,
    officialDate: info.dateDebut ?? null,
    changeSummary: { dateDebut: info.dateDebut, dateFin: info.dateFin },
  }));

  const mitmRows: TableRowDef[] = dataset.mitm.rows.map((m) => ({
    pkValues: [m.cis],
    pkKey: m.cis,
    hash: sha256Hex(JSON.stringify(m)).slice(0, 32),
    insertValues: [
      m.cis, m.codeAtc, m.denomination, m.titulaire, m.exploitant,
      m.datePublication, m.urlBdpm, validCisSet.has(m.cis) ? 0 : 1,
    ],
    cisForChange: m.cis,
    entityId: m.cis,
    officialDate: m.datePublication ?? officialDateBySource.get('mitm') ?? null,
    changeSummary: { codeAtc: m.codeAtc },
  }));

  const termRows: TableRowDef[] = Array.from(termTypes.entries()).map(([term, mask]) => {
    const termType = mask === 3 ? 'both' : mask === 1 ? 'name' : 'substance';
    return {
      pkValues: [term],
      pkKey: term,
      hash: sha256Hex(`${term}|${termType}`).slice(0, 32),
      insertValues: [term, term.slice(0, 2), termType],
      cisForChange: null,
      entityId: term,
      officialDate: null,
      changeSummary: { termType },
    };
  });

  const tokenRows: TableRowDef[] = Array.from(tokenKinds.values()).map((entry) => ({
    pkValues: [entry.token, entry.cis],
    pkKey: `${entry.token}\x1f${entry.cis}`,
    hash: sha256Hex(`${entry.token}|${entry.cis}|${entry.kind}`).slice(0, 32),
    insertValues: [entry.token, entry.cis, entry.kind],
    cisForChange: null,
    entityId: `${entry.token}:${entry.cis}`,
    officialDate: null,
    changeSummary: {},
  }));

  return [
    {
      table: 'medicament_fiches',
      entityType: 'medicament',
      pkCols: ['cis'],
      insertCols: [
        'cis', 'denomination', 'denomination_norm', 'forme', 'forme_norm',
        'statut_amm', 'type_procedure', 'etat_commercialisation', 'commercialisee',
        'date_amm', 'statut_bdm', 'numero_eur', 'titulaires', 'surveillance_renforcee',
        'has_generique', 'has_rupture', 'has_tension', 'is_mitm', 'code_atc',
        'groupe_generique_id', 'summary_json', 'detail_json',
      ],
      rows: ficheRows,
      writeFactor: 2,
    },
    {
      table: 'presentations',
      entityType: 'presentation',
      pkCols: ['cip13'],
      insertCols: [
        'cip13', 'cip7', 'cis', 'libelle', 'statut_administratif', 'etat_commercialisation',
        'commercialisee', 'date_declaration', 'agrement_collectivites',
        'taux_remboursement_raw', 'taux_remboursement_json', 'remboursee',
        'prix_ht', 'prix_public', 'honoraires', 'indications_remboursement', 'orphan_cis',
      ],
      rows: presRows,
      writeFactor: 3,
    },
    {
      table: 'medicament_substances',
      entityType: 'substance',
      pkCols: ['cis', 'code_substance', 'nature'],
      insertCols: [
        'cis', 'code_substance', 'nature', 'denomination', 'denomination_norm',
        'dosage_sample', 'reference_sample', 'orphan_cis',
      ],
      rows: subRows,
      writeFactor: 2,
    },
    {
      table: 'medicament_voies',
      entityType: 'voie',
      pkCols: ['cis', 'voie_norm'],
      insertCols: ['cis', 'voie_norm', 'voie_label'],
      rows: voieRows,
      writeFactor: 2,
    },
    {
      table: 'disponibilites',
      entityType: 'disponibilite',
      pkCols: ['row_key'],
      insertCols: [
        'row_key', 'cis', 'cip13', 'portee', 'code_statut', 'libelle_statut',
        'date_debut', 'date_maj', 'date_remise_dispo', 'url_ansm', 'orphan_cis',
      ],
      rows: dispoRows,
      writeFactor: 2,
    },
    {
      table: 'generiques',
      entityType: 'generique',
      pkCols: ['groupe_id', 'cis', 'type_generique', 'ordre_tri'],
      insertCols: [
        'groupe_id', 'cis', 'type_generique', 'ordre_tri',
        'groupe_libelle', 'groupe_libelle_norm', 'type_libelle', 'orphan_cis',
      ],
      rows: generRows,
      writeFactor: 2,
    },
    {
      table: 'avis_has',
      entityType: 'avis_has',
      pkCols: ['cis', 'code_dossier_has'],
      insertCols: ['cis', 'code_dossier_has', 'smr_json', 'asmr_json', 'liens_ct_json', 'last_date_avis', 'orphan_cis'],
      rows: avisRows,
      writeFactor: 2,
    },
    {
      table: 'has_liens_sans_avis',
      entityType: 'has_lien_orphelin',
      pkCols: ['code_dossier_has'],
      insertCols: ['code_dossier_has', 'liens_json'],
      rows: orphanLinksRows,
      writeFactor: 1,
    },
    {
      table: 'infos_importantes',
      entityType: 'info_importante',
      pkCols: ['row_key'],
      insertCols: ['row_key', 'cis', 'date_debut', 'date_fin', 'texte_brut', 'liens_json', 'orphan_cis'],
      rows: infoRows,
      writeFactor: 2,
    },
    {
      table: 'mitm',
      entityType: 'mitm',
      pkCols: ['cis'],
      insertCols: ['cis', 'code_atc', 'denomination', 'titulaire', 'exploitant', 'date_publication', 'url_bdpm', 'orphan_cis'],
      rows: mitmRows,
      writeFactor: 1,
    },
    {
      table: 'search_terms',
      entityType: 'search_term',
      pkCols: ['term'],
      insertCols: ['term', 'prefix2', 'term_type'],
      rows: termRows,
      writeFactor: 2,
    },
    {
      table: 'search_tokens',
      entityType: 'search_token',
      pkCols: ['token', 'cis'],
      insertCols: ['token', 'cis', 'kind'],
      rows: tokenRows,
      writeFactor: 1,
    },
  ];
}

async function collectFiles(
  options: SyncOptions,
  now: Date
): Promise<{
  snapshot: SnapshotPayload;
  bytesBySource: Record<BdpmSourceId, Uint8Array>;
  filesChecked: number;
}> {
  const bytesBySource = {} as Record<BdpmSourceId, Uint8Array>;
  const sources: SourceFileMetadata[] = [];
  const fetchedAt = now.toISOString();

  if (options.mode === 'replay') {
    const rawDir = options.localRawDir ?? '.bdpm-data/raw';
    for (const spec of BDPM_SOURCES) {
      const filePath = join(rawDir, spec.filename);
      const buf = await readFile(filePath);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const sha256 = sha256Bytes(bytes);
      const r2Key = `raw/sha256/${sha256}.bin`;
      if (!(await options.storage.exists(r2Key))) {
        await options.storage.put(r2Key, bytes, 'application/octet-stream');
      }
      bytesBySource[spec.id] = bytes;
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
      bytesBySource,
      filesChecked: BDPM_SOURCES.length,
    };
  }

  // Mode en ligne : découvre la page /telechargement
  const pageResult = await safeFetchBdpm(BDPM_DOWNLOAD_PAGE_URL, { fetchImpl: options.fetchImpl });
  const pageHtml = new TextDecoder('utf-8').decode(pageResult.bytes);
  const discovery = parseDownloadPageHtml(pageHtml, fetchedAt);

  // Charge le manifeste actif pour réutiliser les empreintes inchangées si récent.
  const activeRelease = await options.db.query<{ manifest_json: string; published_at: string | null }>(
    `SELECT r.manifest_json, r.published_at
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
      // N'interprète jamais un fichier manquant comme une suppression générale.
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
      const cachedBytes = await options.storage.get(prev.r2Key);
      if (cachedBytes) {
        bytesBySource[spec.id] = cachedBytes;
        sources.push({ ...prev, fetchedAt });
        continue;
      }
    }

    const res = await safeFetchBdpm(discovered.url, { fetchImpl: options.fetchImpl });
    const sha256 = sha256Bytes(res.bytes);
    const r2Key = `raw/sha256/${sha256}.bin`;
    if (!(await options.storage.exists(r2Key))) {
      await options.storage.put(r2Key, res.bytes, 'application/octet-stream');
    }
    bytesBySource[spec.id] = res.bytes;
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
      collectedAt: fetchedAt,
      sources,
      unknownResources: discovery.unknownResources,
      missingSources: discovery.missingSources,
    },
    bytesBySource,
    filesChecked: BDPM_SOURCES.length,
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
  const lockTtlMs = options.lockTtlMs ?? 600_000;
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
    // 1. Vérifie s'il existe un snapshot figé à reprendre (chargement multi-jours).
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
    let bytesBySource = {} as Record<BdpmSourceId, Uint8Array>;
    let cursor: CursorState;
    let filesChecked = 0;
    let resumedFromCursor = false;

    if (progressRows[0]) {
      resumedFromCursor = true;
      jobId = progressRows[0].job_id;
      targetRev = progressRows[0].target_rev;
      snapshot = JSON.parse(progressRows[0].snapshot_json) as SnapshotPayload;
      cursor = JSON.parse(progressRows[0].cursor_json) as CursorState;
      for (const s of snapshot.sources) {
        const bytes = await options.storage.get(s.r2Key);
        if (!bytes) throw new Error(`Objet brut figé manquant dans R2 : ${s.r2Key}`);
        bytesBySource[s.sourceId] = bytes;
      }
      filesChecked = snapshot.sources.length;
    } else {
      const collected = await collectFiles(options, startDate);
      snapshot = collected.snapshot;
      bytesBySource = collected.bytesBySource;
      filesChecked = collected.filesChecked;

      // Vérifie si les empreintes SHA-256 des 11 fichiers sont strictement identiques à la version active.
      if (activeRev !== null && !options.forceReprocess) {
        const activeRel = await options.db.query<{ manifest_json: string; parser_version: string }>(
          'SELECT manifest_json, parser_version FROM releases WHERE rev = ?',
          [activeRev]
        );
        if (activeRel[0] && activeRel[0].parser_version === PARSER_VERSION) {
          const prevManifest = JSON.parse(activeRel[0].manifest_json) as { sources: SourceFileMetadata[] };
          const prevMap = new Map(prevManifest.sources.map((s) => [s.sourceId, s.sha256]));
          const allSame = snapshot.sources.every((s) => prevMap.get(s.sourceId) === s.sha256);
          if (allSame && snapshot.unknownResources.length === 0) {
            const finishIso = nowFn().toISOString();
            const m = options.db.getMetrics();
            await addDailyUsage(options.db, day, m.rowsWritten, m.rowsRead, finishIso);
            await options.db.execute(
              `UPDATE sync_state
               SET last_attempt_status = 'no_change',
                   last_attempt_error = NULL,
                   last_success_at = ?,
                   consecutive_failures = 0,
                   updated_at = ?
               WHERE id = 1`,
              [finishIso, finishIso]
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

      const maxRevRow = await options.db.query<{ max_rev: number | null }>(
        'SELECT MAX(rev) AS max_rev FROM releases'
      );
      targetRev = (maxRevRow[0]?.max_rev ?? 0) + 1;
      jobId = randomUUID();
      cursor = { tableIndex: 0, phase: 'close', rowOffset: 0, filesChanged: 0 };

      await options.db.execute(
        `INSERT INTO sync_progress (job_id, target_rev, mode, snapshot_json, cursor_json, status, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'in_progress', ?, ?)`,
        [jobId, targetRev, options.mode, JSON.stringify(snapshot), JSON.stringify(cursor), startDate.toISOString(), startDate.toISOString()]
      );
    }

    // 2. Parse complet des 11 fichiers
    const dataset = parseAllBdpmFiles(bytesBySource);
    const enrichedSources: SourceFileMetadata[] = snapshot.sources.map((s) => {
      const report = dataset[s.sourceId];
      return {
        ...s,
        encoding: report.encoding,
        readLines: report.readLines,
        emptyLines: report.emptyLines,
        duplicateLines: report.duplicateLines,
        rejectedLines: report.rejectedLines,
        parsedRows: report.parsedRows,
      };
    });

    // 3. Validation avant écriture
    let previousCounts: Record<string, number> | null = null;
    if (activeRev !== null) {
      const prevRel = await options.db.query<{ counts_json: string }>(
        'SELECT counts_json FROM releases WHERE rev = ?',
        [activeRev]
      );
      if (prevRel[0]?.counts_json) {
        previousCounts = JSON.parse(prevRel[0].counts_json) as Record<string, number>;
      }
    }
    const validation = validateDataset(dataset, previousCounts, {
      allowSmallFixture: options.allowSmallFixture,
    });
    if (snapshot.unknownResources.length > 0) {
      validation.anomalies.push({
        severity: 'warning',
        sourceId: 'discovery',
        code: 'UNKNOWN_RESOURCES',
        message: `${snapshot.unknownResources.length} ressource(s) nouvelle(s) détectée(s) et non importée(s) automatiquement`,
        count: snapshot.unknownResources.length,
      });
    }
    if (!validation.ok) {
      const msg = validation.anomalies
        .filter((a) => a.severity === 'blocking')
        .map((a) => `${a.sourceId}: ${a.message}`)
        .join(' | ');
      throw new Error(`Validation bloquante échouée : ${msg}`);
    }

    // 4. Vérifie le nombre de fichiers modifiés par rapport à la révision active.
    let filesChanged = enrichedSources.length;
    if (activeRev !== null) {
      const prevRel = await options.db.query<{ manifest_json: string }>(
        'SELECT manifest_json FROM releases WHERE rev = ?',
        [activeRev]
      );
      if (prevRel[0]?.manifest_json) {
        const prevManifest = JSON.parse(prevRel[0].manifest_json) as { sources: SourceFileMetadata[] };
        const prevMap = new Map(prevManifest.sources.map((s) => [s.sourceId, s.sha256]));
        filesChanged = enrichedSources.filter((s) => prevMap.get(s.sourceId) !== s.sha256).length;
      }
    }

    // 5. Enregistre ou met à jour la release en 'staging'.
    const officialDates = Object.fromEntries(enrichedSources.map((s) => [s.sourceId, s.officialDate]));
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

    // 6. Diff MVCC reprenable table par table avec respect strict du budget D1 & durée max.
    const plans = buildTablePlans(dataset, enrichedSources);
    const changesToLog: ChangeEntry[] = [];
    const baseUsage = await getDailyUsage(options.db, day);

    for (let tIdx = cursor.tableIndex; tIdx < plans.length; tIdx++) {
      const plan = plans[tIdx]!;
      // Charge l'état actif pour ce plan afin de n'écrire QUE les différences.
      const selectCols = [...plan.pkCols, 'content_hash'].join(', ');
      const existingRows = await options.db.query<Record<string, SqlParam>>(
        `SELECT ${selectCols} FROM ${plan.table} WHERE valid_to_rev IS NULL AND valid_from_rev < ?`,
        [targetRev]
      );
      const alreadyStaged = await options.db.query<Record<string, SqlParam>>(
        `SELECT ${selectCols} FROM ${plan.table} WHERE valid_from_rev = ?`,
        [targetRev]
      );

      const activeMap = new Map<string, { hash: string; pkValues: SqlParam[] }>();
      for (const r of existingRows) {
        const pkVals = plan.pkCols.map((c) => r[c] ?? null);
        activeMap.set(pkVals.join('\x1f'), { hash: String(r.content_hash ?? ''), pkValues: pkVals });
      }
      const stagedSet = new Set<string>();
      for (const r of alreadyStaged) {
        stagedSet.add(plan.pkCols.map((c) => r[c] ?? null).join('\x1f'));
      }

      const targetMap = new Map<string, TableRowDef>();
      const toInsert: TableRowDef[] = [];
      for (const row of plan.rows) {
        targetMap.set(row.pkKey, row);
        const existing = activeMap.get(row.pkKey);
        if (existing && existing.hash === row.hash) {
          continue; // Inchangé : 0 écriture !
        }
        if (stagedSet.has(row.pkKey)) {
          continue; // Déjà écrit dans une exécution précédente reprise par curseur.
        }
        toInsert.push(row);
        if (activeRev !== null && plan.entityType !== 'search_term' && plan.entityType !== 'search_token' && plan.entityType !== 'voie') {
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
          toClose.push(existing.pkValues);
          if (!target && activeRev !== null && plan.entityType !== 'search_term' && plan.entityType !== 'search_token' && plan.entityType !== 'voie') {
            changesToLog.push({
              entityType: plan.entityType,
              entityId: existing.pkValues.join(':'),
              cis: plan.entityType === 'medicament' ? String(existing.pkValues[0] ?? '') : null,
              changeType: 'removed',
              dateOfficielle: null,
              summary: {},
            });
          }
        }
      }

      const wherePk = plan.pkCols.map((c) => `${c} = ?`).join(' AND ');
      const startPhase = tIdx === cursor.tableIndex ? cursor.phase : 'close';
      const startOffset = tIdx === cursor.tableIndex ? cursor.rowOffset : 0;

      // Phase A : fermer les anciennes lignes modifiées/supprimées
      if (startPhase === 'close') {
        for (let off = startOffset; off < toClose.length; off += batchSize) {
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
              cursor: { tableIndex: tIdx, phase: 'close', rowOffset: off, filesChanged },
              pausedReason, filesChecked, filesChanged, anomalies: validation.anomalies,
              nowIso: nowFn().toISOString(),
            });
          }

          const slice = toClose.slice(off, off + batchSize);
          const stmts: SqlStatement[] = slice.map((pkVals) => ({
            sql: `UPDATE ${plan.table} SET valid_to_rev = ? WHERE ${wherePk} AND valid_to_rev IS NULL`,
            params: [targetRev, ...pkVals],
          }));
          await options.db.batch(stmts);
        }
      }

      // Phase B : insérer les nouvelles lignes ou versions modifiées
      const insertOffset = tIdx === cursor.tableIndex && startPhase === 'insert' ? startOffset : 0;
      const allCols = [...plan.insertCols, 'valid_from_rev', 'valid_to_rev', 'content_hash'];
      const placeholders = allCols.map(() => '?').join(', ');
      const insertSql = `INSERT OR IGNORE INTO ${plan.table} (${allCols.join(', ')}) VALUES (${placeholders})`;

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
        const stmts: SqlStatement[] = slice.map((row) => ({
          sql: insertSql,
          params: [...row.insertValues, targetRev, null, row.hash],
        }));
        await options.db.batch(stmts);
      }

      // Met à jour le curseur après chaque table terminée.
      cursor = { tableIndex: tIdx + 1, phase: 'close', rowOffset: 0, filesChanged };
      await options.db.execute(
        'UPDATE sync_progress SET cursor_json = ?, updated_at = ? WHERE job_id = ?',
        [JSON.stringify(cursor), nowFn().toISOString(), jobId]
      );
    }

    // 7. Génération & upload des exports vérifiés (avant bascule publique).
    const publishIso = nowFn().toISOString();
    let exportsResult: GeneratedExports | undefined;
    let exportArtifacts: ExportArtifact[] = [];
    if (!options.skipExports) {
      exportsResult = await generateAndUploadExports({
        rev: targetRev,
        publishedAt: publishIso,
        dataset,
        sources: enrichedSources,
        storage: options.storage,
      });
      exportArtifacts = exportsResult.artifacts;
    }

    // 8. Enregistrement du journal des changements (pour /v1/changements et /v1/medicaments/:cis/historique).
    if (changesToLog.length > 0) {
      const capped = changesToLog.slice(0, 5000);
      const stmts: SqlStatement[] = capped.map((ch) => ({
        sql: `INSERT INTO changes (rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          targetRev, ch.entityType, ch.entityId, ch.cis, ch.changeType,
          ch.dateOfficielle, publishIso, JSON.stringify(ch.summary),
        ],
      }));
      await options.db.batch(stmts);
    } else if (activeRev === null) {
      // Première observation : consigne l'événement de création de la base.
      await options.db.execute(
        `INSERT INTO changes (rev, entity_type, entity_id, cis, change_type, date_officielle, date_detection, summary_json)
         VALUES (?, 'release', ?, NULL, 'added', ?, ?, ?)`,
        [
          targetRev,
          String(targetRev),
          snapshot.pageDate,
          publishIso,
          JSON.stringify({ message: 'Import initial OpenBDPM', counts: validation.counts }),
        ]
      );
    }

    // 9. Sauvegarde du manifeste dans R2 et bascule atomique du pointeur actif.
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
      `UPDATE releases
       SET status = 'published', published_at = ?, exports_json = ?
       WHERE rev = ?`,
      [publishIso, JSON.stringify(exportArtifacts), targetRev]
    );
    if (activeRev !== null && activeRev !== targetRev) {
      await options.db.execute(
        `UPDATE releases SET status = 'superseded' WHERE rev = ? AND status = 'published'`,
        [activeRev]
      );
    }

    // Bascule atomique unique sur active_pointer : conserve activeRev en previous_rev pour rollback.
    await options.db.execute(
      `UPDATE active_pointer
       SET previous_rev = active_rev, active_rev = ?, updated_at = ?
       WHERE id = 1`,
      [targetRev, publishIso]
    );

    await options.db.execute(
      `UPDATE sync_progress SET status = 'completed', completed_at = ?, updated_at = ? WHERE job_id = ?`,
      [publishIso, publishIso, jobId]
    );

    // Purge bornée des révisions obsolètes (< min(active_rev, previous_rev)) sans risquer la publication.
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
           last_static_revalidate_at = ?,
           consecutive_failures = 0,
           updated_at = ?
       WHERE id = 1`,
      [publishIso, publishIso, targetRev, publishIso, publishIso]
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
] as const;

export interface CleanupResult {
  readonly rowsDeleted: number;
  readonly exportsDeleted: number;
  readonly runsDeleted: number;
}

/**
 * Purge bornée des données obsolètes pour rester durablement sous la limite D1 (500 Mo) et R2.
 * - Conserve toujours la révision active ET `previous_rev` (donc seuil <= min(active_rev, previous_rev)).
 * - Ne supprime jamais les fichiers bruts `raw/sha256/*` ni les manifestes.
 * - S'arrête proprement avant d'entamer la marge du budget D1 quotidien ou le délai max.
 */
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
    Date.now() - startMs < maxRunDurationMs &&
    baseWritten + params.db.getMetrics().rowsWritten + est <= dailyWriteBudget;

  const ptrRows = await params.db.query<{ active_rev: number | null; previous_rev: number | null }>(
    'SELECT active_rev, previous_rev FROM active_pointer WHERE id = 1'
  );
  const activeRev = ptrRows[0]?.active_rev ?? null;
  const previousRev = ptrRows[0]?.previous_rev ?? null;

  if (activeRev !== null && previousRev !== null) {
    const minRetainedRev = Math.min(activeRev, previousRev);

    // 1. Suppression par lots des lignes MVCC fermées au plus tard à `minRetainedRev`
    // (invisibles à la fois pour active_rev et pour un rollback vers previous_rev).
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

    // 2. Suppression dans R2 des exports liés aux révisions < minRetainedRev.
    const oldReleases = await params.db.query<{ rev: number; exports_json: string | null }>(
      `SELECT rev, exports_json FROM releases
       WHERE status IN ('superseded', 'rolled_back')
         AND rev < ?
         AND exports_json IS NOT NULL
         AND exports_json != '[]'`,
      [minRetainedRev]
    );
    for (const rel of oldReleases) {
      if (!rel.exports_json) continue;
      let artifacts: ExportArtifact[] = [];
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
      if (hasBudget(2)) {
        await params.db.execute(`UPDATE releases SET exports_json = '[]' WHERE rev = ?`, [rel.rev]);
      }
    }
  }

  // 3. Purge des anciens logs d'exécution sync_runs (> 90 jours).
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

/** Retour arrière atomique sur la révision précédente validée. */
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
