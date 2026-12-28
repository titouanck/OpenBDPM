import { DISPO_STATUS_LABELS, GENERIQUE_TYPE_LABELS } from './constants.js';
import { sha256Hex } from './hash.js';
import {
  decodeBdpmBytes,
  normalizeReimbursementRates,
  nullableText,
  parseBdpmPrice,
  parseCompactDate,
  parseFlexibleDate,
  parseFrDate,
  splitSemicolonList,
} from './normalize.js';
import { sanitizeInfoImportanteHtml, sanitizeUrl } from './sanitize.js';
import type {
  CompositionRow,
  CpdRow,
  DisponibiliteRow,
  GeneriqueRow,
  HasEvaluationRow,
  HasLinkRow,
  InfoImportanteRow,
  MitmRow,
  ParsedDataset,
  ParseReport,
  ParseWarning,
  PresentationRow,
  SpecialiteRow,
} from './types.js';

function splitPhysicalLines(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/);
  // Ignore uniquement le dernier segment vide produit par un saut de ligne final.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function makeReport<T>(
  sourceId: ParseReport<T>['sourceId'],
  encoding: ParseReport<T>['encoding'],
  readLines: number,
  emptyLines: number,
  duplicateLines: number,
  rejectedLines: number,
  warnings: ParseWarning[],
  rows: T[]
): ParseReport<T> {
  return {
    sourceId,
    encoding,
    readLines,
    emptyLines,
    duplicateLines,
    rejectedLines,
    parsedRows: rows.length,
    warnings,
    rows,
  };
}

function pushWarning(warnings: ParseWarning[], warning: ParseWarning): void {
  // Borne la mémoire sur les fichiers très volumineux tout en gardant les 50 premiers exemples.
  if (warnings.length < 50) {
    warnings.push(warning);
  }
}

export function parseSpecialites(bytes: Uint8Array): ParseReport<SpecialiteRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: SpecialiteRow[] = [];
  const warnings: ParseWarning[] = [];
  const seenCis = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 12) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'BAD_COLUMN_COUNT',
        line: i + 1,
        message: `Attendu 12 colonnes, reçu ${cols.length}`,
      });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    if (!/^\d+$/.test(cis)) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_CIS', line: i + 1, message: `CIS invalide: ${cis}` });
      continue;
    }
    if (seenCis.has(cis)) {
      duplicateLines++;
      pushWarning(warnings, { code: 'DUPLICATE_CIS', line: i + 1, message: `CIS dupliqué: ${cis}` });
      continue;
    }
    seenCis.add(cis);

    const dateAmmRaw = cols[7] ?? '';
    const dateAmm = parseFrDate(dateAmmRaw);
    if (dateAmmRaw.trim() && !dateAmm) {
      pushWarning(warnings, { code: 'INVALID_DATE', line: i + 1, message: `Date AMM invalide: ${dateAmmRaw}` });
    }

    const survRaw = (cols[11] ?? '').trim().toLowerCase();
    if (survRaw !== 'oui' && survRaw !== 'non') {
      pushWarning(warnings, {
        code: 'UNEXPECTED_SURVEILLANCE',
        line: i + 1,
        message: `Valeur surveillance inattendue: ${cols[11] ?? ''}`,
      });
    }

    rows.push({
      cis,
      denomination: (cols[1] ?? '').trim(),
      formePharmaceutique: (cols[2] ?? '').trim(),
      voiesAdministration: splitSemicolonList(cols[3] ?? ''),
      statutAmm: (cols[4] ?? '').trim(),
      typeProcedureAmm: (cols[5] ?? '').trim(),
      etatCommercialisation: (cols[6] ?? '').trim(),
      dateAmm,
      statutBdm: nullableText(cols[8] ?? ''),
      numeroAutorisationEuropeenne: nullableText(cols[9] ?? ''),
      titulaires: splitSemicolonList(cols[10] ?? ''),
      surveillanceRenforcee: survRaw === 'oui',
    });
  }

  return makeReport('specialites', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parsePresentations(bytes: Uint8Array): ParseReport<PresentationRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: PresentationRow[] = [];
  const warnings: ParseWarning[] = [];
  const seenCip13 = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 13) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'BAD_COLUMN_COUNT',
        line: i + 1,
        message: `Attendu 13 colonnes, reçu ${cols.length}`,
      });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    const cip7 = (cols[1] ?? '').trim();
    const cip13 = (cols[6] ?? '').trim();
    if (!/^\d+$/.test(cis) || !/^\d{13}$/.test(cip13)) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'INVALID_ID',
        line: i + 1,
        message: `CIS/CIP13 invalide: ${cis} / ${cip13}`,
      });
      continue;
    }
    if (seenCip13.has(cip13)) {
      duplicateLines++;
      pushWarning(warnings, { code: 'DUPLICATE_CIP13', line: i + 1, message: `CIP13 dupliqué: ${cip13}` });
      continue;
    }
    seenCip13.add(cip13);

    const tauxRaw = nullableText(cols[8] ?? '');
    const prixMedRaw = cols[9] ?? '';
    const prixPubRaw = cols[10] ?? '';
    const honoRaw = cols[11] ?? '';

    const prixMedicamentEuro = parseBdpmPrice(prixMedRaw);
    const prixPublicEuro = parseBdpmPrice(prixPubRaw);
    const honorairesDispensationEuro = parseBdpmPrice(honoRaw);

    if (prixMedRaw.trim() && prixMedicamentEuro === null) {
      pushWarning(warnings, { code: 'INVALID_PRICE', line: i + 1, message: `Prix médicament illisible: ${prixMedRaw}` });
    }
    if (prixPubRaw.trim() && prixPublicEuro === null) {
      pushWarning(warnings, { code: 'INVALID_PRICE', line: i + 1, message: `Prix public illisible: ${prixPubRaw}` });
    }
    if (honoRaw.trim() && honorairesDispensationEuro === null) {
      pushWarning(warnings, { code: 'INVALID_PRICE', line: i + 1, message: `Honoraires illisibles: ${honoRaw}` });
    }

    rows.push({
      cis,
      cip7,
      libelle: (cols[2] ?? '').trim(),
      statutAdministratif: (cols[3] ?? '').trim(),
      etatCommercialisation: (cols[4] ?? '').trim(),
      dateDeclarationCommercialisation: parseFrDate(cols[5] ?? ''),
      cip13,
      agrementCollectivites: (cols[7] ?? '').trim(),
      tauxRemboursementBrut: tauxRaw,
      tauxRemboursement: normalizeReimbursementRates(cols[8] ?? ''),
      prixMedicamentEuro,
      prixPublicEuro,
      honorairesDispensationEuro,
      indicationsRemboursement: nullableText(cols[12] ?? ''),
    });
  }

  return makeReport('presentations', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parseCompositions(bytes: Uint8Array): ParseReport<CompositionRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: CompositionRow[] = [];
  const warnings: ParseWarning[] = [];
  let emptyLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 8) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'BAD_COLUMN_COUNT',
        line: i + 1,
        message: `Attendu 8 colonnes, reçu ${cols.length}`,
      });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    const natureRaw = (cols[6] ?? '').trim().toUpperCase();
    if (!/^\d+$/.test(cis) || (natureRaw !== 'SA' && natureRaw !== 'FT' && natureRaw !== 'ST')) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'INVALID_COMPOSITION',
        line: i + 1,
        message: `CIS ou nature invalide: ${cis} / ${natureRaw}`,
      });
      continue;
    }
    if (natureRaw === 'ST') {
      pushWarning(warnings, {
        code: 'LEGACY_ST_NATURE',
        line: i + 1,
        message: 'Nature ST détectée (valeur attendue dans les données réelles : FT)',
      });
    }

    rows.push({
      cis,
      elementPharmaceutique: (cols[1] ?? '').trim(),
      codeSubstance: (cols[2] ?? '').trim(),
      denominationSubstance: (cols[3] ?? '').trim(),
      dosage: nullableText(cols[4] ?? ''),
      referenceDosage: nullableText(cols[5] ?? ''),
      nature: natureRaw,
      numeroLiaison: nullableText(cols[7] ?? ''),
    });
  }

  return makeReport('compositions', encoding, lines.length, emptyLines, 0, rejectedLines, warnings, rows);
}

function parseHasEval(
  sourceId: 'has_smr' | 'has_asmr',
  bytes: Uint8Array
): ParseReport<HasEvaluationRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: HasEvaluationRow[] = [];
  const warnings: ParseWarning[] = [];
  let emptyLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 6) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'BAD_COLUMN_COUNT',
        line: i + 1,
        message: `Attendu 6 colonnes, reçu ${cols.length}`,
      });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    const codeDossierHas = (cols[1] ?? '').trim();
    if (!/^\d+$/.test(cis) || !codeDossierHas) {
      rejectedLines++;
      pushWarning(warnings, {
        code: 'INVALID_HAS_ROW',
        line: i + 1,
        message: `CIS/dossier HAS invalide: ${cis} / ${codeDossierHas}`,
      });
      continue;
    }

    const rawDate = cols[3] ?? '';
    const dateAvis = parseCompactDate(rawDate) ?? parseFlexibleDate(rawDate);
    if (rawDate.trim() && !dateAvis) {
      pushWarning(warnings, { code: 'INVALID_DATE', line: i + 1, message: `Date avis HAS invalide: ${rawDate}` });
    }

    rows.push({
      cis,
      codeDossierHas,
      motifEvaluation: nullableText(cols[2] ?? ''),
      dateAvis,
      valeur: nullableText(cols[4] ?? ''),
      libelle: nullableText(cols[5] ?? ''),
    });
  }

  return makeReport(sourceId, encoding, lines.length, emptyLines, 0, rejectedLines, warnings, rows);
}

export function parseHasSmr(bytes: Uint8Array): ParseReport<HasEvaluationRow> {
  return parseHasEval('has_smr', bytes);
}

export function parseHasAsmr(bytes: Uint8Array): ParseReport<HasEvaluationRow> {
  return parseHasEval('has_asmr', bytes);
}

export function parseHasLiens(bytes: Uint8Array): ParseReport<HasLinkRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: HasLinkRow[] = [];
  const warnings: ParseWarning[] = [];
  const seen = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 2) {
      rejectedLines++;
      pushWarning(warnings, { code: 'BAD_COLUMN_COUNT', line: i + 1, message: `Attendu 2 colonnes, reçu ${cols.length}` });
      continue;
    }
    const codeDossierHas = (cols[0] ?? '').trim();
    const url = sanitizeUrl(cols[1] ?? '');
    if (!codeDossierHas || !url) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_LINK', line: i + 1, message: `Lien HAS invalide ligne ${i + 1}` });
      continue;
    }
    const dedupeKey = `${codeDossierHas}\x1f${url}`;
    if (seen.has(dedupeKey)) {
      duplicateLines++;
      continue;
    }
    seen.add(dedupeKey);
    rows.push({ codeDossierHas, url });
  }

  return makeReport('has_liens', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parseGeneriques(bytes: Uint8Array): ParseReport<GeneriqueRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: GeneriqueRow[] = [];
  const warnings: ParseWarning[] = [];
  const seen = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 5) {
      rejectedLines++;
      pushWarning(warnings, { code: 'BAD_COLUMN_COUNT', line: i + 1, message: `Attendu 5 colonnes, reçu ${cols.length}` });
      continue;
    }
    const groupeId = (cols[0] ?? '').trim();
    const cis = (cols[2] ?? '').trim();
    const typeCode = (cols[3] ?? '').trim();
    const ordreTri = (cols[4] ?? '').trim();
    if (!groupeId || !/^\d+$/.test(cis)) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_GENERIQUE', line: i + 1, message: `Groupe/CIS invalide: ${groupeId} / ${cis}` });
      continue;
    }
    const typeLibelle = GENERIQUE_TYPE_LABELS[typeCode] ?? `type ${typeCode}`;
    if (!(typeCode in GENERIQUE_TYPE_LABELS)) {
      pushWarning(warnings, { code: 'UNKNOWN_GENERIQUE_TYPE', line: i + 1, message: `Type générique inconnu: ${typeCode}` });
    }
    const dedupeKey = `${groupeId}\x1f${cis}\x1f${typeCode}\x1f${ordreTri}`;
    if (seen.has(dedupeKey)) {
      duplicateLines++;
      continue;
    }
    seen.add(dedupeKey);
    rows.push({
      groupeId,
      libelleGroupe: (cols[1] ?? '').trim(),
      cis,
      typeCode,
      typeLibelle,
      ordreTri,
    });
  }

  return makeReport('generiques', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parseCpd(bytes: Uint8Array): ParseReport<CpdRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: CpdRow[] = [];
  const warnings: ParseWarning[] = [];
  let emptyLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 2) {
      rejectedLines++;
      pushWarning(warnings, { code: 'BAD_COLUMN_COUNT', line: i + 1, message: `Attendu 2 colonnes, reçu ${cols.length}` });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    const condition = (cols[1] ?? '').trim();
    if (!/^\d+$/.test(cis) || !condition) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_CPD', line: i + 1, message: `CPD invalide ligne ${i + 1}` });
      continue;
    }
    rows.push({ cis, condition });
  }

  return makeReport('cpd', encoding, lines.length, emptyLines, 0, rejectedLines, warnings, rows);
}

export function parseDisponibilites(bytes: Uint8Array): ParseReport<DisponibiliteRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: DisponibiliteRow[] = [];
  const warnings: ParseWarning[] = [];
  const seenKeys = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 8) {
      rejectedLines++;
      pushWarning(warnings, { code: 'BAD_COLUMN_COUNT', line: i + 1, message: `Attendu 8 colonnes, reçu ${cols.length}` });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    const rawCip = (cols[1] ?? '').trim();
    if (!/^\d+$/.test(cis)) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_CIS', line: i + 1, message: `CIS invalide: ${cis}` });
      continue;
    }
    // Un CIP vide signifie que toutes les présentations commercialisées du CIS sont concernées.
    // On n'invente jamais de CIP.
    const cip13 = rawCip.length > 0 ? rawCip : null;
    const portee: 'cis' | 'cip13' = cip13 === null ? 'cis' : 'cip13';
    if (cip13 !== null && !/^\d{13}$/.test(cip13)) {
      pushWarning(warnings, {
        code: 'UNEXPECTED_CIP_FORMAT',
        line: i + 1,
        message: `Format CIP inattendu dans dispo: ${cip13}`,
      });
    }

    const codeStatut = (cols[2] ?? '').trim();
    const libelleStatut = (cols[3] ?? '').trim() || (DISPO_STATUS_LABELS[codeStatut] ?? `Statut ${codeStatut}`);
    const dateDebut = parseFrDate(cols[4] ?? '');
    const dateMiseAJour = parseFrDate(cols[5] ?? '');
    const dateRemiseDisposition = parseFrDate(cols[6] ?? '');
    const urlAnsm = sanitizeUrl(cols[7] ?? '');

    const rowKey = sha256Hex(
      [
        cis,
        cip13 ?? '',
        codeStatut,
        libelleStatut,
        dateDebut ?? '',
        dateMiseAJour ?? '',
        dateRemiseDisposition ?? '',
        urlAnsm ?? '',
      ].join('\x1f')
    ).slice(0, 32);

    if (seenKeys.has(rowKey)) {
      duplicateLines++;
      continue;
    }
    seenKeys.add(rowKey);

    rows.push({
      rowKey,
      cis,
      cip13,
      portee,
      codeStatut,
      libelleStatut,
      dateDebut,
      dateMiseAJour,
      dateRemiseDisposition,
      urlAnsm,
    });
  }

  return makeReport('disponibilites', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parseMitm(bytes: Uint8Array): ParseReport<MitmRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: MitmRow[] = [];
  const warnings: ParseWarning[] = [];
  const seenCis = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 7) {
      rejectedLines++;
      pushWarning(warnings, { code: 'BAD_COLUMN_COUNT', line: i + 1, message: `Attendu 7 colonnes, reçu ${cols.length}` });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    if (!/^\d+$/.test(cis)) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_CIS', line: i + 1, message: `CIS invalide: ${cis}` });
      continue;
    }
    if (seenCis.has(cis)) {
      duplicateLines++;
      continue;
    }
    seenCis.add(cis);

    rows.push({
      cis,
      codeAtc: nullableText(cols[1] ?? ''),
      denomination: (cols[2] ?? '').trim(),
      titulaire: nullableText(cols[3] ?? ''),
      exploitant: nullableText(cols[4] ?? ''),
      datePublication: parseFrDate(cols[5] ?? ''),
      urlBdpm: sanitizeUrl(cols[6] ?? ''),
    });
  }

  return makeReport('mitm', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parseInfosImportantes(bytes: Uint8Array): ParseReport<InfoImportanteRow> {
  const { text, encoding } = decodeBdpmBytes(bytes);
  const lines = splitPhysicalLines(text);
  const rows: InfoImportanteRow[] = [];
  const warnings: ParseWarning[] = [];
  const seenKeys = new Set<string>();
  let emptyLines = 0;
  let duplicateLines = 0;
  let rejectedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      emptyLines++;
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 4) {
      rejectedLines++;
      pushWarning(warnings, { code: 'BAD_COLUMN_COUNT', line: i + 1, message: `Attendu 4 colonnes, reçu ${cols.length}` });
      continue;
    }
    const cis = (cols[0] ?? '').trim();
    if (!/^\d+$/.test(cis)) {
      rejectedLines++;
      pushWarning(warnings, { code: 'INVALID_CIS', line: i + 1, message: `CIS invalide: ${cis}` });
      continue;
    }
    // Les données réelles sont en YYYY-MM-DD (le PDF v5 indique JJ/MM/AAAA par erreur).
    const dateDebut = parseFlexibleDate(cols[1] ?? '');
    const dateFin = parseFlexibleDate(cols[2] ?? '');
    const { texteBrut, liens } = sanitizeInfoImportanteHtml(cols.slice(3).join('\t'));

    const rowKey = sha256Hex(
      [cis, dateDebut ?? '', dateFin ?? '', texteBrut, JSON.stringify(liens)].join('\x1f')
    ).slice(0, 32);

    if (seenKeys.has(rowKey)) {
      duplicateLines++;
      continue;
    }
    seenKeys.add(rowKey);

    rows.push({
      rowKey,
      cis,
      dateDebut,
      dateFin,
      texteBrut,
      liens,
    });
  }

  return makeReport('infos_importantes', encoding, lines.length, emptyLines, duplicateLines, rejectedLines, warnings, rows);
}

export function parseAllBdpmFiles(files: Record<keyof ParsedDataset, Uint8Array>): ParsedDataset {
  return {
    specialites: parseSpecialites(files.specialites),
    presentations: parsePresentations(files.presentations),
    compositions: parseCompositions(files.compositions),
    has_smr: parseHasSmr(files.has_smr),
    has_asmr: parseHasAsmr(files.has_asmr),
    has_liens: parseHasLiens(files.has_liens),
    generiques: parseGeneriques(files.generiques),
    cpd: parseCpd(files.cpd),
    disponibilites: parseDisponibilites(files.disponibilites),
    mitm: parseMitm(files.mitm),
    infos_importantes: parseInfosImportantes(files.infos_importantes),
  };
}
