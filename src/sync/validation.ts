import type { ParsedDataset } from '../shared/types.js';

export interface ValidationAnomaly {
  readonly severity: 'blocking' | 'documented' | 'warning';
  readonly sourceId: string;
  readonly code: string;
  readonly message: string;
  readonly count?: number;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly anomalies: ValidationAnomaly[];
  readonly counts: Record<string, number>;
}

const MINIMUM_EXPECTED_ROWS: Partial<Record<keyof ParsedDataset, number>> = {
  specialites: 1000,
  presentations: 1000,
  compositions: 1000,
};

/**
 * Vérifie la cohérence d'un jeu de données BDPM avant toute bascule de version.
 * Distingue :
 * - Anomalies bloquantes (fichier tronqué, chute brutale de volume > 20 %, taux de rejet élevé) ;
 * - Exceptions réelles documentées (CIS orphelins connus dans la BDPM, doublons dispo, lignes vides CPD) ;
 * - Fichiers légitimement vides (disponibilites / infos_importantes peuvent baisser fortement).
 */
export function validateDataset(
  dataset: ParsedDataset,
  previousCounts: Record<string, number> | null,
  options: { allowSmallFixture?: boolean } = {}
): ValidationResult {
  const anomalies: ValidationAnomaly[] = [];
  const counts: Record<string, number> = {};

  const entries = Object.entries(dataset) as Array<[keyof ParsedDataset, ParsedDataset[keyof ParsedDataset]]>;
  const validCisSet = new Set(dataset.specialites.rows.map((r) => r.cis));

  for (const [key, report] of entries) {
    counts[key] = report.parsedRows;

    if (report.readLines > 0 && report.rejectedLines / report.readLines > 0.02) {
      anomalies.push({
        severity: 'blocking',
        sourceId: key,
        code: 'HIGH_REJECT_RATE',
        message: `Taux de lignes rejetées trop élevé (${report.rejectedLines}/${report.readLines})`,
        count: report.rejectedLines,
      });
    }

    if (!options.allowSmallFixture) {
      const minRows = MINIMUM_EXPECTED_ROWS[key];
      if (minRows !== undefined && report.parsedRows < minRows) {
        anomalies.push({
          severity: 'blocking',
          sourceId: key,
          code: 'TRUNCATED_FILE',
          message: `Volume insuffisant (${report.parsedRows} < ${minRows}) — fichier probablement tronqué`,
          count: report.parsedRows,
        });
      }
    }

    // Détection de variation de volume anormale par rapport à la révision active.
    if (previousCounts && previousCounts[key] && previousCounts[key] >= 100) {
      const prev = previousCounts[key];
      const deltaRatio = (report.parsedRows - prev) / prev;
      if (key !== 'disponibilites' && key !== 'infos_importantes' && deltaRatio < -0.2) {
        anomalies.push({
          severity: 'blocking',
          sourceId: key,
          code: 'VOLUME_DROP',
          message: `Chute de volume de ${Math.round(deltaRatio * 100)} % (${prev} -> ${report.parsedRows})`,
          count: report.parsedRows,
        });
      }
    }

    if (report.emptyLines > 0) {
      anomalies.push({
        severity: 'documented',
        sourceId: key,
        code: 'EMPTY_LINES',
        message: `${report.emptyLines} ligne(s) vide(s) ignorée(s)`,
        count: report.emptyLines,
      });
    }

    if (report.duplicateLines > 0) {
      anomalies.push({
        severity: 'documented',
        sourceId: key,
        code: 'DUPLICATE_LINES',
        message: `${report.duplicateLines} doublon(s) exact(s) dédupliqué(s)`,
        count: report.duplicateLines,
      });
    }

    if (report.warnings.length > 0 && report.rejectedLines > 0) {
      anomalies.push({
        severity: 'warning',
        sourceId: key,
        code: 'REJECTED_LINES',
        message: `${report.rejectedLines} ligne(s) rejetée(s) (voir avertissements)`,
        count: report.rejectedLines,
      });
    }
  }

  // Exceptions documentées : références vers des CIS absents de CIS_bdpm.txt (médicaments arrêtés > 2 ans).
  const orphanChecks: Array<[string, string[]]> = [
    ['presentations', dataset.presentations.rows.map((r) => r.cis)],
    ['has_smr', dataset.has_smr.rows.map((r) => r.cis)],
    ['has_asmr', dataset.has_asmr.rows.map((r) => r.cis)],
    ['generiques', dataset.generiques.rows.map((r) => r.cis)],
    ['disponibilites', dataset.disponibilites.rows.map((r) => r.cis)],
    ['mitm', dataset.mitm.rows.map((r) => r.cis)],
    ['infos_importantes', dataset.infos_importantes.rows.map((r) => r.cis)],
  ];

  for (const [sourceId, cisList] of orphanChecks) {
    const orphans = new Set<string>();
    for (const cis of cisList) {
      if (!validCisSet.has(cis)) orphans.add(cis);
    }
    if (orphans.size > 0) {
      anomalies.push({
        severity: 'documented',
        sourceId,
        code: 'ORPHAN_CIS',
        message: `${orphans.size} CIS absents de CIS_bdpm.txt (conservés avec orphanCis=true)`,
        count: orphans.size,
      });
    }
  }

  // Détection de dossiers HAS liés sans SMR/ASMR.
  const evalDossiers = new Set<string>();
  for (const r of dataset.has_smr.rows) evalDossiers.add(r.codeDossierHas);
  for (const r of dataset.has_asmr.rows) evalDossiers.add(r.codeDossierHas);
  const orphanDossiers = new Set<string>();
  for (const r of dataset.has_liens.rows) {
    if (!evalDossiers.has(r.codeDossierHas)) orphanDossiers.add(r.codeDossierHas);
  }
  if (orphanDossiers.size > 0) {
    anomalies.push({
      severity: 'documented',
      sourceId: 'has_liens',
      code: 'ORPHAN_HAS_DOSSIERS',
      message: `${orphanDossiers.size} dossier(s) HAS sans évaluation SMR/ASMR associée (conservés)`,
      count: orphanDossiers.size,
    });
  }

  const hasBlocking = anomalies.some((a) => a.severity === 'blocking');
  return { ok: !hasBlocking, anomalies, counts };
}
