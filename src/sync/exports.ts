import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import { ATTRIBUTION_INFO, PARSER_VERSION } from '../shared/constants.js';
import { sha256Bytes } from '../shared/hash.js';
import type { ExportArtifact, ParsedDataset, SourceFileMetadata } from '../shared/types.js';
import type { ObjectStorage } from './storage.js';

function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildCsv(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null>>): string {
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(row.map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

export interface GeneratedExports {
  readonly artifacts: ExportArtifact[];
  readonly verification: {
    readonly jsonOk: boolean;
    readonly csvZipOk: boolean;
    readonly csvFilesCount: number;
    readonly sqliteOk: boolean;
    readonly sqliteIntegrity: string;
    readonly sqliteCounts: Record<string, number>;
  };
}

/**
 * Génère les 3 exports (JSON complet, ZIP de 11 CSV relationnels, SQLite relationnel)
 * pour la révision donnée, les vérifie intégralement par relecture, puis les envoie vers R2.
 */
export async function generateAndUploadExports(params: {
  rev: number;
  publishedAt: string;
  dataset: ParsedDataset;
  sources: SourceFileMetadata[];
  storage: ObjectStorage;
}): Promise<GeneratedExports> {
  const { rev, publishedAt, dataset, sources, storage } = params;
  const officialDates = Object.fromEntries(sources.map((s) => [s.sourceId, s.officialDate]));

  const attributionText = [
    `OpenBDPM — Révision ${rev} (${publishedAt})`,
    `Source : ${ATTRIBUTION_INFO.source} (${ATTRIBUTION_INFO.url})`,
    `Licence des données : ${ATTRIBUTION_INFO.licence} (${ATTRIBUTION_INFO.licenceUrl})`,
    `Licence du code : MIT`,
    `Version du parseur : ${PARSER_VERSION}`,
    `Avertissement : ${ATTRIBUTION_INFO.avertissement}`,
    '',
    'Dates officielles par fichier :',
    ...sources.map((s) => `- ${s.filename} : ${s.officialDate ?? 'inconnue'} (${s.parsedRows} lignes)`),
  ].join('\n');

  // 1. Export JSON complet
  const jsonPayload = {
    meta: {
      version: rev,
      publishedAt,
      parserVersion: PARSER_VERSION,
      datesOfficielles: officialDates,
      attribution: ATTRIBUTION_INFO,
    },
    specialites: dataset.specialites.rows,
    presentations: dataset.presentations.rows,
    compositions: dataset.compositions.rows,
    hasSmr: dataset.has_smr.rows,
    hasAsmr: dataset.has_asmr.rows,
    hasLiensCt: dataset.has_liens.rows,
    generiques: dataset.generiques.rows,
    conditionsPrescriptionDelivrance: dataset.cpd.rows,
    disponibilites: dataset.disponibilites.rows,
    mitm: dataset.mitm.rows,
    informationsImportantes: dataset.infos_importantes.rows,
  };
  const jsonBytes = strToU8(JSON.stringify(jsonPayload));
  // Vérification relecture JSON
  const rereadJson = JSON.parse(strFromU8(jsonBytes)) as { specialites: unknown[]; meta: { version: number } };
  const jsonOk =
    rereadJson.meta.version === rev &&
    rereadJson.specialites.length === dataset.specialites.rows.length;

  // 2. Export CSV relationnel (ZIP de 11 CSV + ATTRIBUTION.txt)
  const csvMap: Record<string, Uint8Array> = {
    'ATTRIBUTION.txt': strToU8(attributionText + '\n'),
    'specialites.csv': strToU8(
      buildCsv(
        ['cis', 'denomination', 'formePharmaceutique', 'voiesAdministration', 'statutAmm', 'typeProcedureAmm', 'etatCommercialisation', 'dateAmm', 'statutBdm', 'numeroAutorisationEuropeenne', 'titulaires', 'surveillanceRenforcee'],
        dataset.specialites.rows.map((r) => [
          r.cis, r.denomination, r.formePharmaceutique, r.voiesAdministration.join(';'),
          r.statutAmm, r.typeProcedureAmm, r.etatCommercialisation, r.dateAmm,
          r.statutBdm, r.numeroAutorisationEuropeenne, r.titulaires.join(';'), r.surveillanceRenforcee,
        ])
      )
    ),
    'presentations.csv': strToU8(
      buildCsv(
        ['cis', 'cip7', 'cip13', 'libelle', 'statutAdministratif', 'etatCommercialisation', 'dateDeclarationCommercialisation', 'agrementCollectivites', 'tauxRemboursementBrut', 'prixMedicamentEuro', 'prixPublicEuro', 'honorairesDispensationEuro', 'indicationsRemboursement'],
        dataset.presentations.rows.map((r) => [
          r.cis, r.cip7, r.cip13, r.libelle, r.statutAdministratif, r.etatCommercialisation,
          r.dateDeclarationCommercialisation, r.agrementCollectivites, r.tauxRemboursementBrut,
          r.prixMedicamentEuro, r.prixPublicEuro, r.honorairesDispensationEuro, r.indicationsRemboursement,
        ])
      )
    ),
    'compositions.csv': strToU8(
      buildCsv(
        ['cis', 'elementPharmaceutique', 'codeSubstance', 'denominationSubstance', 'dosage', 'referenceDosage', 'nature', 'numeroLiaison'],
        dataset.compositions.rows.map((r) => [
          r.cis, r.elementPharmaceutique, r.codeSubstance, r.denominationSubstance,
          r.dosage, r.referenceDosage, r.nature, r.numeroLiaison,
        ])
      )
    ),
    'has_smr.csv': strToU8(
      buildCsv(
        ['cis', 'codeDossierHas', 'motifEvaluation', 'dateAvis', 'valeur', 'libelle'],
        dataset.has_smr.rows.map((r) => [r.cis, r.codeDossierHas, r.motifEvaluation, r.dateAvis, r.valeur, r.libelle])
      )
    ),
    'has_asmr.csv': strToU8(
      buildCsv(
        ['cis', 'codeDossierHas', 'motifEvaluation', 'dateAvis', 'valeur', 'libelle'],
        dataset.has_asmr.rows.map((r) => [r.cis, r.codeDossierHas, r.motifEvaluation, r.dateAvis, r.valeur, r.libelle])
      )
    ),
    'has_liens_ct.csv': strToU8(
      buildCsv(
        ['codeDossierHas', 'url'],
        dataset.has_liens.rows.map((r) => [r.codeDossierHas, r.url])
      )
    ),
    'generiques.csv': strToU8(
      buildCsv(
        ['groupeId', 'libelleGroupe', 'cis', 'typeCode', 'typeLibelle', 'ordreTri'],
        dataset.generiques.rows.map((r) => [r.groupeId, r.libelleGroupe, r.cis, r.typeCode, r.typeLibelle, r.ordreTri])
      )
    ),
    'conditions_prescription_delivrance.csv': strToU8(
      buildCsv(
        ['cis', 'condition'],
        dataset.cpd.rows.map((r) => [r.cis, r.condition])
      )
    ),
    'disponibilites.csv': strToU8(
      buildCsv(
        ['cis', 'cip13', 'portee', 'codeStatut', 'libelleStatut', 'dateDebut', 'dateMiseAJour', 'dateRemiseDisposition', 'urlAnsm'],
        dataset.disponibilites.rows.map((r) => [
          r.cis, r.cip13, r.portee, r.codeStatut, r.libelleStatut,
          r.dateDebut, r.dateMiseAJour, r.dateRemiseDisposition, r.urlAnsm,
        ])
      )
    ),
    'mitm.csv': strToU8(
      buildCsv(
        ['cis', 'codeAtc', 'denomination', 'titulaire', 'exploitant', 'datePublication', 'urlBdpm'],
        dataset.mitm.rows.map((r) => [r.cis, r.codeAtc, r.denomination, r.titulaire, r.exploitant, r.datePublication, r.urlBdpm])
      )
    ),
    'informations_importantes.csv': strToU8(
      buildCsv(
        ['cis', 'dateDebut', 'dateFin', 'texteBrut', 'liensJson'],
        dataset.infos_importantes.rows.map((r) => [r.cis, r.dateDebut, r.dateFin, r.texteBrut, JSON.stringify(r.liens)])
      )
    ),
  };

  const zipBytes = zipSync(csvMap, { level: 6 });
  // Vérification relecture ZIP + en-têtes CSV
  const unzipped = unzipSync(zipBytes);
  const csvFilesCount = Object.keys(unzipped).filter((k) => k.endsWith('.csv')).length;
  const specCsvLines = strFromU8(unzipped['specialites.csv'] ?? new Uint8Array()).trim().split('\n').length - 1;
  const csvZipOk = csvFilesCount === 11 && specCsvLines === dataset.specialites.rows.length;

  // 3. Export SQLite relationnel propre (11 tables + metadata)
  const tmpDir = await mkdtemp(join(tmpdir(), 'openbdpm-export-'));
  const sqliteFile = join(tmpDir, `openbdpm-v${rev}.sqlite`);
  let sqliteBytes: Uint8Array;
  let sqliteIntegrity = 'error';
  const sqliteCounts: Record<string, number> = {};

  try {
    const db = new DatabaseSync(sqliteFile);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE specialites (
        cis TEXT PRIMARY KEY, denomination TEXT, forme_pharmaceutique TEXT,
        voies_administration TEXT, statut_amm TEXT, type_procedure_amm TEXT,
        etat_commercialisation TEXT, date_amm TEXT, statut_bdm TEXT,
        numero_autorisation_europeenne TEXT, titulaires TEXT, surveillance_renforcee INTEGER
      );
      CREATE TABLE presentations (
        cip13 TEXT PRIMARY KEY, cip7 TEXT, cis TEXT, libelle TEXT,
        statut_administratif TEXT, etat_commercialisation TEXT,
        date_declaration_commercialisation TEXT, agrement_collectivites TEXT,
        taux_remboursement_brut TEXT, prix_medicament_euro TEXT,
        prix_public_euro TEXT, honoraires_dispensation_euro TEXT,
        indications_remboursement TEXT
      );
      CREATE TABLE compositions (
        cis TEXT, element_pharmaceutique TEXT, code_substance TEXT,
        denomination_substance TEXT, dosage TEXT, reference_dosage TEXT,
        nature TEXT, numero_liaison TEXT
      );
      CREATE TABLE has_smr (
        cis TEXT, code_dossier_has TEXT, motif_evaluation TEXT,
        date_avis TEXT, valeur TEXT, libelle TEXT
      );
      CREATE TABLE has_asmr (
        cis TEXT, code_dossier_has TEXT, motif_evaluation TEXT,
        date_avis TEXT, valeur TEXT, libelle TEXT
      );
      CREATE TABLE has_liens_ct (code_dossier_has TEXT, url TEXT);
      CREATE TABLE generiques (
        groupe_id TEXT, libelle_groupe TEXT, cis TEXT,
        type_code TEXT, type_libelle TEXT, ordre_tri TEXT
      );
      CREATE TABLE conditions_prescription_delivrance (cis TEXT, condition TEXT);
      CREATE TABLE disponibilites (
        cis TEXT, cip13 TEXT, portee TEXT, code_statut TEXT, libelle_statut TEXT,
        date_debut TEXT, date_mise_a_jour TEXT, date_remise_disposition TEXT, url_ansm TEXT
      );
      CREATE TABLE mitm (
        cis TEXT PRIMARY KEY, code_atc TEXT, denomination TEXT,
        titulaire TEXT, exploitant TEXT, date_publication TEXT, url_bdpm TEXT
      );
      CREATE TABLE informations_importantes (
        cis TEXT, date_debut TEXT, date_fin TEXT, texte_brut TEXT, liens_json TEXT
      );
      CREATE INDEX idx_pres_cis ON presentations(cis);
      CREATE INDEX idx_pres_cip7 ON presentations(cip7);
      CREATE INDEX idx_compo_cis ON compositions(cis);
      CREATE INDEX idx_smr_cis ON has_smr(cis);
      CREATE INDEX idx_smr_dossier ON has_smr(code_dossier_has);
      CREATE INDEX idx_asmr_cis ON has_asmr(cis);
      CREATE INDEX idx_asmr_dossier ON has_asmr(code_dossier_has);
      CREATE INDEX idx_liens_dossier ON has_liens_ct(code_dossier_has);
      CREATE INDEX idx_gener_cis ON generiques(cis);
      CREATE INDEX idx_cpd_cis ON conditions_prescription_delivrance(cis);
      CREATE INDEX idx_dispo_cis ON disponibilites(cis);
      CREATE INDEX idx_infos_cis ON informations_importantes(cis);
    `);

    db.exec('BEGIN;');
    const insMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
    insMeta.run('version', String(rev));
    insMeta.run('published_at', publishedAt);
    insMeta.run('parser_version', PARSER_VERSION);
    insMeta.run('source', ATTRIBUTION_INFO.source);
    insMeta.run('source_url', ATTRIBUTION_INFO.url);
    insMeta.run('licence', ATTRIBUTION_INFO.licence);
    insMeta.run('dates_officielles', JSON.stringify(officialDates));

    const insSpec = db.prepare('INSERT INTO specialites VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of dataset.specialites.rows) {
      insSpec.run(
        r.cis, r.denomination, r.formePharmaceutique, r.voiesAdministration.join(';'),
        r.statutAmm, r.typeProcedureAmm, r.etatCommercialisation, r.dateAmm,
        r.statutBdm, r.numeroAutorisationEuropeenne, r.titulaires.join(';'), r.surveillanceRenforcee ? 1 : 0
      );
    }

    const insPres = db.prepare('INSERT INTO presentations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of dataset.presentations.rows) {
      insPres.run(
        r.cip13, r.cip7, r.cis, r.libelle, r.statutAdministratif, r.etatCommercialisation,
        r.dateDeclarationCommercialisation, r.agrementCollectivites, r.tauxRemboursementBrut,
        r.prixMedicamentEuro, r.prixPublicEuro, r.honorairesDispensationEuro, r.indicationsRemboursement
      );
    }

    const insCompo = db.prepare('INSERT INTO compositions VALUES (?,?,?,?,?,?,?,?)');
    for (const r of dataset.compositions.rows) {
      insCompo.run(r.cis, r.elementPharmaceutique, r.codeSubstance, r.denominationSubstance, r.dosage, r.referenceDosage, r.nature, r.numeroLiaison);
    }

    const insSmr = db.prepare('INSERT INTO has_smr VALUES (?,?,?,?,?,?)');
    for (const r of dataset.has_smr.rows) {
      insSmr.run(r.cis, r.codeDossierHas, r.motifEvaluation, r.dateAvis, r.valeur, r.libelle);
    }

    const insAsmr = db.prepare('INSERT INTO has_asmr VALUES (?,?,?,?,?,?)');
    for (const r of dataset.has_asmr.rows) {
      insAsmr.run(r.cis, r.codeDossierHas, r.motifEvaluation, r.dateAvis, r.valeur, r.libelle);
    }

    const insLien = db.prepare('INSERT INTO has_liens_ct VALUES (?,?)');
    for (const r of dataset.has_liens.rows) {
      insLien.run(r.codeDossierHas, r.url);
    }

    const insGen = db.prepare('INSERT INTO generiques VALUES (?,?,?,?,?,?)');
    for (const r of dataset.generiques.rows) {
      insGen.run(r.groupeId, r.libelleGroupe, r.cis, r.typeCode, r.typeLibelle, r.ordreTri);
    }

    const insCpd = db.prepare('INSERT INTO conditions_prescription_delivrance VALUES (?,?)');
    for (const r of dataset.cpd.rows) {
      insCpd.run(r.cis, r.condition);
    }

    const insDispo = db.prepare('INSERT INTO disponibilites VALUES (?,?,?,?,?,?,?,?,?)');
    for (const r of dataset.disponibilites.rows) {
      insDispo.run(r.cis, r.cip13, r.portee, r.codeStatut, r.libelleStatut, r.dateDebut, r.dateMiseAJour, r.dateRemiseDisposition, r.urlAnsm);
    }

    const insMitm = db.prepare('INSERT INTO mitm VALUES (?,?,?,?,?,?,?)');
    for (const r of dataset.mitm.rows) {
      insMitm.run(r.cis, r.codeAtc, r.denomination, r.titulaire, r.exploitant, r.datePublication, r.urlBdpm);
    }

    const insInfo = db.prepare('INSERT INTO informations_importantes VALUES (?,?,?,?,?)');
    for (const r of dataset.infos_importantes.rows) {
      insInfo.run(r.cis, r.dateDebut, r.dateFin, r.texteBrut, JSON.stringify(r.liens));
    }
    db.exec('COMMIT;');
    db.close();

    // Vérification par réouverture
    const checkDb = new DatabaseSync(sqliteFile);
    const integrityRow = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined;
    sqliteIntegrity = integrityRow?.integrity_check ?? 'unknown';
    for (const tbl of [
      'specialites', 'presentations', 'compositions', 'has_smr', 'has_asmr',
      'has_liens_ct', 'generiques', 'conditions_prescription_delivrance',
      'disponibilites', 'mitm', 'informations_importantes',
    ]) {
      const c = checkDb.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get() as { n: number };
      sqliteCounts[tbl] = c.n;
    }
    checkDb.close();

    const buf = await readFile(sqliteFile);
    sqliteBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  const sqliteOk =
    sqliteIntegrity === 'ok' &&
    sqliteCounts.specialites === dataset.specialites.rows.length &&
    sqliteCounts.presentations === dataset.presentations.rows.length &&
    sqliteCounts.disponibilites === dataset.disponibilites.rows.length;

  if (!jsonOk || !csvZipOk || !sqliteOk) {
    throw new Error(
      `Échec de vérification des exports : jsonOk=${jsonOk}, csvZipOk=${csvZipOk}, sqliteOk=${sqliteOk} (${sqliteIntegrity})`
    );
  }

  const artifacts: ExportArtifact[] = [
    {
      format: 'json',
      r2Key: `exports/rev-${rev}/openbdpm-v${rev}.json`,
      filename: `openbdpm-v${rev}.json`,
      contentType: 'application/json; charset=utf-8',
      sizeBytes: jsonBytes.byteLength,
      sha256: sha256Bytes(jsonBytes),
    },
    {
      format: 'csv',
      r2Key: `exports/rev-${rev}/openbdpm-v${rev}-csv.zip`,
      filename: `openbdpm-v${rev}-csv.zip`,
      contentType: 'application/zip',
      sizeBytes: zipBytes.byteLength,
      sha256: sha256Bytes(zipBytes),
    },
    {
      format: 'sqlite',
      r2Key: `exports/rev-${rev}/openbdpm-v${rev}.sqlite`,
      filename: `openbdpm-v${rev}.sqlite`,
      contentType: 'application/vnd.sqlite3',
      sizeBytes: sqliteBytes.byteLength,
      sha256: sha256Bytes(sqliteBytes),
    },
  ];

  await storage.put(artifacts[0]!.r2Key, jsonBytes, artifacts[0]!.contentType);
  await storage.put(artifacts[1]!.r2Key, zipBytes, artifacts[1]!.contentType);
  await storage.put(artifacts[2]!.r2Key, sqliteBytes, artifacts[2]!.contentType);

  return {
    artifacts,
    verification: {
      jsonOk,
      csvZipOk,
      csvFilesCount,
      sqliteOk,
      sqliteIntegrity,
      sqliteCounts,
    },
  };
}
