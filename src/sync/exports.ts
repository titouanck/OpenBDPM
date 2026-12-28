import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Zip, ZipDeflate, strToU8 } from 'fflate';
import { ATTRIBUTION_INFO, PARSER_VERSION } from '../shared/constants.js';
import type { ExportArtifact, ParsedDataset, SourceFileMetadata } from '../shared/types.js';
import { sha256NodeFile } from './crypto-node.js';
import type { ObjectStorage } from './storage.js';

export type SourceLoader = <K extends keyof ParsedDataset>(sourceId: K) => Promise<ParsedDataset[K]>;

function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = stream.write(chunk, 'utf8');
    if (ok) {
      resolve();
      return;
    }
    const onDrain = () => {
      stream.removeListener('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      stream.removeListener('drain', onDrain);
      reject(err);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

function closeStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once('finish', resolve);
    stream.once('error', reject);
    stream.end();
  });
}

async function writeJsonArrayStream(
  stream: ReturnType<typeof createWriteStream>,
  key: string,
  rows: readonly unknown[],
  leadingComma: boolean
): Promise<number> {
  await writeChunk(stream, `${leadingComma ? ',' : ''}"${key}":[`);
  for (let i = 0; i < rows.length; i++) {
    await writeChunk(stream, `${i > 0 ? ',' : ''}${JSON.stringify(rows[i])}`);
  }
  await writeChunk(stream, ']');
  return rows.length;
}

function feedCsvFileToZip(
  zip: Zip,
  filename: string,
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null>>
): void {
  const entry = new ZipDeflate(filename, { level: 6 });
  zip.add(entry);
  entry.push(strToU8(headers.join(',') + '\n'), false);
  const chunkLines: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    chunkLines.push(rows[i]!.map(csvCell).join(','));
    if (chunkLines.length >= 250) {
      entry.push(strToU8(chunkLines.join('\n') + '\n'), false);
      chunkLines.length = 0;
    }
  }
  if (chunkLines.length > 0) {
    entry.push(strToU8(chunkLines.join('\n') + '\n'), false);
  }
  entry.push(new Uint8Array(0), true);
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
 * Génère les 3 exports (JSON, ZIP de 11 CSV, SQLite 11 tables) en flux
 * une famille à la fois afin de rester largement sous 512 Mio sur Cloud Run
 * (chaque fichier temporaire est supprimé aussitôt après son upload R2).
 */
export async function generateAndUploadExports(params: {
  rev: number;
  publishedAt: string;
  loadSource: SourceLoader;
  sources: SourceFileMetadata[];
  expectedCounts: Record<string, number>;
  storage: ObjectStorage;
}): Promise<GeneratedExports> {
  const { rev, publishedAt, loadSource, sources, expectedCounts, storage } = params;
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

  const tmpDir = await mkdtemp(join(tmpdir(), 'openbdpm-export-'));

  try {
    // 1. Export JSON en flux (une seule famille en RAM à la fois)
    const jsonFile = join(tmpDir, `openbdpm-v${rev}.json`);
    const jsonStream = createWriteStream(jsonFile);
    await writeChunk(
      jsonStream,
      `{"meta":${JSON.stringify({
        version: rev,
        publishedAt,
        parserVersion: PARSER_VERSION,
        datesOfficielles: officialDates,
        attribution: ATTRIBUTION_INFO,
      })},`
    );

    const jsonOrder: Array<[keyof ParsedDataset, string]> = [
      ['specialites', 'specialites'],
      ['presentations', 'presentations'],
      ['compositions', 'compositions'],
      ['has_smr', 'hasSmr'],
      ['has_asmr', 'hasAsmr'],
      ['has_liens', 'hasLiensCt'],
      ['generiques', 'generiques'],
      ['cpd', 'conditionsPrescriptionDelivrance'],
      ['disponibilites', 'disponibilites'],
      ['mitm', 'mitm'],
      ['infos_importantes', 'informationsImportantes'],
    ];

    let jsonSpecWritten = 0;
    for (let i = 0; i < jsonOrder.length; i++) {
      const [sourceId, jsonKey] = jsonOrder[i]!;
      const report = await loadSource(sourceId);
      const count = await writeJsonArrayStream(jsonStream, jsonKey, report.rows, i > 0);
      if (sourceId === 'specialites') jsonSpecWritten = count;
    }
    await writeChunk(jsonStream, '}');
    await closeStream(jsonStream);

    // Vérification légère de l'enveloppe JSON (début/fin + compte) sans tout recharger en RAM
    const jsonStat = await stat(jsonFile);
    const fh = await open(jsonFile, 'r');
    const headBuf = Buffer.alloc(Math.min(64, jsonStat.size));
    const tailBuf = Buffer.alloc(Math.min(16, jsonStat.size));
    await fh.read(headBuf, 0, headBuf.length, 0);
    await fh.read(tailBuf, 0, tailBuf.length, Math.max(0, jsonStat.size - tailBuf.length));
    await fh.close();
    const jsonOk =
      headBuf.toString('utf8').startsWith('{"meta":') &&
      tailBuf.toString('utf8').endsWith('}') &&
      jsonSpecWritten === (expectedCounts.specialites ?? 0);
    if (!jsonOk) {
      throw new Error('Échec de vérification de l’export JSON en flux');
    }

    const jsonArtifact: ExportArtifact = {
      format: 'json',
      r2Key: `exports/rev-${rev}/openbdpm-v${rev}.json`,
      filename: `openbdpm-v${rev}.json`,
      contentType: 'application/json; charset=utf-8',
      sizeBytes: jsonStat.size,
      sha256: await sha256NodeFile(jsonFile),
    };
    await storage.putFile(jsonArtifact.r2Key, jsonFile, jsonArtifact.contentType);
    await unlink(jsonFile);

    // 2. Export CSV ZIP en flux (fflate.Zip écrit directement sur disque)
    const zipFile = join(tmpDir, `openbdpm-v${rev}-csv.zip`);
    const zipStream = createWriteStream(zipFile);
    let zipError: unknown = null;
    let csvFilesCount = 0;

    const zip = new Zip((err, data, final) => {
      if (err) {
        zipError = err;
        zipStream.destroy(err);
        return;
      }
      if (data && data.byteLength > 0) {
        zipStream.write(data);
      }
      if (final) {
        zipStream.end();
      }
    });

    const zipDone = new Promise<void>((resolve, reject) => {
      zipStream.once('finish', () => (zipError ? reject(zipError) : resolve()));
      zipStream.once('error', reject);
    });

    const attrEntry = new ZipDeflate('ATTRIBUTION.txt', { level: 6 });
    zip.add(attrEntry);
    attrEntry.push(strToU8(attributionText + '\n'), true);

    {
      const r = await loadSource('specialites');
      feedCsvFileToZip(
        zip, 'specialites.csv',
        ['cis', 'denomination', 'formePharmaceutique', 'voiesAdministration', 'statutAmm', 'typeProcedureAmm', 'etatCommercialisation', 'dateAmm', 'statutBdm', 'numeroAutorisationEuropeenne', 'titulaires', 'surveillanceRenforcee'],
        r.rows.map((x) => [x.cis, x.denomination, x.formePharmaceutique, x.voiesAdministration.join(';'), x.statutAmm, x.typeProcedureAmm, x.etatCommercialisation, x.dateAmm, x.statutBdm, x.numeroAutorisationEuropeenne, x.titulaires.join(';'), x.surveillanceRenforcee])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('presentations');
      feedCsvFileToZip(
        zip, 'presentations.csv',
        ['cis', 'cip7', 'cip13', 'libelle', 'statutAdministratif', 'etatCommercialisation', 'dateDeclarationCommercialisation', 'agrementCollectivites', 'tauxRemboursementBrut', 'prixMedicamentEuro', 'prixPublicEuro', 'honorairesDispensationEuro', 'indicationsRemboursement'],
        r.rows.map((x) => [x.cis, x.cip7, x.cip13, x.libelle, x.statutAdministratif, x.etatCommercialisation, x.dateDeclarationCommercialisation, x.agrementCollectivites, x.tauxRemboursementBrut, x.prixMedicamentEuro, x.prixPublicEuro, x.honorairesDispensationEuro, x.indicationsRemboursement])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('compositions');
      feedCsvFileToZip(
        zip, 'compositions.csv',
        ['cis', 'elementPharmaceutique', 'codeSubstance', 'denominationSubstance', 'dosage', 'referenceDosage', 'nature', 'numeroLiaison'],
        r.rows.map((x) => [x.cis, x.elementPharmaceutique, x.codeSubstance, x.denominationSubstance, x.dosage, x.referenceDosage, x.nature, x.numeroLiaison])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('has_smr');
      feedCsvFileToZip(
        zip, 'has_smr.csv',
        ['cis', 'codeDossierHas', 'motifEvaluation', 'dateAvis', 'valeur', 'libelle'],
        r.rows.map((x) => [x.cis, x.codeDossierHas, x.motifEvaluation, x.dateAvis, x.valeur, x.libelle])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('has_asmr');
      feedCsvFileToZip(
        zip, 'has_asmr.csv',
        ['cis', 'codeDossierHas', 'motifEvaluation', 'dateAvis', 'valeur', 'libelle'],
        r.rows.map((x) => [x.cis, x.codeDossierHas, x.motifEvaluation, x.dateAvis, x.valeur, x.libelle])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('has_liens');
      feedCsvFileToZip(zip, 'has_liens_ct.csv', ['codeDossierHas', 'url'], r.rows.map((x) => [x.codeDossierHas, x.url]));
      csvFilesCount++;
    }
    {
      const r = await loadSource('generiques');
      feedCsvFileToZip(
        zip, 'generiques.csv',
        ['groupeId', 'libelleGroupe', 'cis', 'typeCode', 'typeLibelle', 'ordreTri'],
        r.rows.map((x) => [x.groupeId, x.libelleGroupe, x.cis, x.typeCode, x.typeLibelle, x.ordreTri])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('cpd');
      feedCsvFileToZip(zip, 'conditions_prescription_delivrance.csv', ['cis', 'condition'], r.rows.map((x) => [x.cis, x.condition]));
      csvFilesCount++;
    }
    {
      const r = await loadSource('disponibilites');
      feedCsvFileToZip(
        zip, 'disponibilites.csv',
        ['cis', 'cip13', 'portee', 'codeStatut', 'libelleStatut', 'dateDebut', 'dateMiseAJour', 'dateRemiseDisposition', 'urlAnsm'],
        r.rows.map((x) => [x.cis, x.cip13, x.portee, x.codeStatut, x.libelleStatut, x.dateDebut, x.dateMiseAJour, x.dateRemiseDisposition, x.urlAnsm])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('mitm');
      feedCsvFileToZip(
        zip, 'mitm.csv',
        ['cis', 'codeAtc', 'denomination', 'titulaire', 'exploitant', 'datePublication', 'urlBdpm'],
        r.rows.map((x) => [x.cis, x.codeAtc, x.denomination, x.titulaire, x.exploitant, x.datePublication, x.urlBdpm])
      );
      csvFilesCount++;
    }
    {
      const r = await loadSource('infos_importantes');
      feedCsvFileToZip(
        zip, 'informations_importantes.csv',
        ['cis', 'dateDebut', 'dateFin', 'texteBrut', 'liensJson'],
        r.rows.map((x) => [x.cis, x.dateDebut, x.dateFin, x.texteBrut, JSON.stringify(x.liens)])
      );
      csvFilesCount++;
    }

    zip.end();
    await zipDone;

    const zipStat = await stat(zipFile);
    const zfh = await open(zipFile, 'r');
    const zipMagic = Buffer.alloc(4);
    await zfh.read(zipMagic, 0, 4, 0);
    await zfh.close();
    const csvZipOk =
      csvFilesCount === 11 &&
      zipStat.size > 100 &&
      zipMagic[0] === 0x50 &&
      zipMagic[1] === 0x4b;
    if (!csvZipOk) {
      throw new Error(`Échec de vérification de l’export CSV ZIP (${csvFilesCount} fichiers)`);
    }

    const csvArtifact: ExportArtifact = {
      format: 'csv',
      r2Key: `exports/rev-${rev}/openbdpm-v${rev}-csv.zip`,
      filename: `openbdpm-v${rev}-csv.zip`,
      contentType: 'application/zip',
      sizeBytes: zipStat.size,
      sha256: await sha256NodeFile(zipFile),
    };
    await storage.putFile(csvArtifact.r2Key, zipFile, csvArtifact.contentType);
    await unlink(zipFile);

    // 3. Export SQLite relationnel propre (11 tables + metadata, 1 famille à la fois)
    const sqliteFile = join(tmpDir, `openbdpm-v${rev}.sqlite`);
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

    {
      const r = await loadSource('specialites');
      const ins = db.prepare('INSERT INTO specialites VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const x of r.rows) {
        ins.run(x.cis, x.denomination, x.formePharmaceutique, x.voiesAdministration.join(';'), x.statutAmm, x.typeProcedureAmm, x.etatCommercialisation, x.dateAmm, x.statutBdm, x.numeroAutorisationEuropeenne, x.titulaires.join(';'), x.surveillanceRenforcee ? 1 : 0);
      }
    }
    {
      const r = await loadSource('presentations');
      const ins = db.prepare('INSERT INTO presentations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
      for (const x of r.rows) {
        ins.run(x.cip13, x.cip7, x.cis, x.libelle, x.statutAdministratif, x.etatCommercialisation, x.dateDeclarationCommercialisation, x.agrementCollectivites, x.tauxRemboursementBrut, x.prixMedicamentEuro, x.prixPublicEuro, x.honorairesDispensationEuro, x.indicationsRemboursement);
      }
    }
    {
      const r = await loadSource('compositions');
      const ins = db.prepare('INSERT INTO compositions VALUES (?,?,?,?,?,?,?,?)');
      for (const x of r.rows) {
        ins.run(x.cis, x.elementPharmaceutique, x.codeSubstance, x.denominationSubstance, x.dosage, x.referenceDosage, x.nature, x.numeroLiaison);
      }
    }
    {
      const r = await loadSource('has_smr');
      const ins = db.prepare('INSERT INTO has_smr VALUES (?,?,?,?,?,?)');
      for (const x of r.rows) ins.run(x.cis, x.codeDossierHas, x.motifEvaluation, x.dateAvis, x.valeur, x.libelle);
    }
    {
      const r = await loadSource('has_asmr');
      const ins = db.prepare('INSERT INTO has_asmr VALUES (?,?,?,?,?,?)');
      for (const x of r.rows) ins.run(x.cis, x.codeDossierHas, x.motifEvaluation, x.dateAvis, x.valeur, x.libelle);
    }
    {
      const r = await loadSource('has_liens');
      const ins = db.prepare('INSERT INTO has_liens_ct VALUES (?,?)');
      for (const x of r.rows) ins.run(x.codeDossierHas, x.url);
    }
    {
      const r = await loadSource('generiques');
      const ins = db.prepare('INSERT INTO generiques VALUES (?,?,?,?,?,?)');
      for (const x of r.rows) ins.run(x.groupeId, x.libelleGroupe, x.cis, x.typeCode, x.typeLibelle, x.ordreTri);
    }
    {
      const r = await loadSource('cpd');
      const ins = db.prepare('INSERT INTO conditions_prescription_delivrance VALUES (?,?)');
      for (const x of r.rows) ins.run(x.cis, x.condition);
    }
    {
      const r = await loadSource('disponibilites');
      const ins = db.prepare('INSERT INTO disponibilites VALUES (?,?,?,?,?,?,?,?,?)');
      for (const x of r.rows) ins.run(x.cis, x.cip13, x.portee, x.codeStatut, x.libelleStatut, x.dateDebut, x.dateMiseAJour, x.dateRemiseDisposition, x.urlAnsm);
    }
    {
      const r = await loadSource('mitm');
      const ins = db.prepare('INSERT INTO mitm VALUES (?,?,?,?,?,?,?)');
      for (const x of r.rows) ins.run(x.cis, x.codeAtc, x.denomination, x.titulaire, x.exploitant, x.datePublication, x.urlBdpm);
    }
    {
      const r = await loadSource('infos_importantes');
      const ins = db.prepare('INSERT INTO informations_importantes VALUES (?,?,?,?,?)');
      for (const x of r.rows) ins.run(x.cis, x.dateDebut, x.dateFin, x.texteBrut, JSON.stringify(x.liens));
    }
    db.exec('COMMIT;');
    db.close();

    // Vérification par réouverture
    const checkDb = new DatabaseSync(sqliteFile);
    const integrityRow = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string } | undefined;
    const sqliteIntegrity = integrityRow?.integrity_check ?? 'unknown';
    const sqliteCounts: Record<string, number> = {};
    for (const tbl of [
      'specialites', 'presentations', 'compositions', 'has_smr', 'has_asmr',
      'has_liens_ct', 'generiques', 'conditions_prescription_delivrance',
      'disponibilites', 'mitm', 'informations_importantes',
    ]) {
      const c = checkDb.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get() as { n: number };
      sqliteCounts[tbl] = c.n;
    }
    checkDb.close();

    const sqliteOk =
      sqliteIntegrity === 'ok' &&
      sqliteCounts.specialites === (expectedCounts.specialites ?? 0) &&
      sqliteCounts.presentations === (expectedCounts.presentations ?? 0) &&
      sqliteCounts.disponibilites === (expectedCounts.disponibilites ?? 0);
    if (!sqliteOk) {
      throw new Error(`Échec de vérification de l’export SQLite (${sqliteIntegrity})`);
    }

    const sqliteStat = await stat(sqliteFile);
    const sqliteArtifact: ExportArtifact = {
      format: 'sqlite',
      r2Key: `exports/rev-${rev}/openbdpm-v${rev}.sqlite`,
      filename: `openbdpm-v${rev}.sqlite`,
      contentType: 'application/vnd.sqlite3',
      sizeBytes: sqliteStat.size,
      sha256: await sha256NodeFile(sqliteFile),
    };
    await storage.putFile(sqliteArtifact.r2Key, sqliteFile, sqliteArtifact.contentType);
    await unlink(sqliteFile);

    return {
      artifacts: [jsonArtifact, csvArtifact, sqliteArtifact],
      verification: {
        jsonOk: true,
        csvZipOk: true,
        csvFilesCount,
        sqliteOk: true,
        sqliteIntegrity,
        sqliteCounts,
      },
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}
