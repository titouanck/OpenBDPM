/**
 * Reconnaissance prudente des dosages et unités.
 * Règle métier stricte :
 * - On ne rapproche "1 g" et "1 000 mg" QUE si la dimension (masse/volume/ui)
 *   et le type (quantité unitaire vs concentration) sont identiques.
 * - On ne confond jamais une concentration (ex. "1 g / 100 ml", "5 %") avec une quantité ("1 g").
 */

export type UnitDimension = 'mass' | 'volume' | 'ui';

export interface ParsedDosage {
  readonly value: number;
  readonly unit: string;
  readonly dimension: UnitDimension;
  /** Valeur normalisée en unité de base : µg pour masse, µl pour volume, ui pour UI. */
  readonly baseValue: number;
  readonly isConcentration: boolean;
  readonly perClause: string | null;
}

const MASS_TO_UG: Readonly<Record<string, number>> = {
  kg: 1_000_000_000,
  g: 1_000_000,
  gr: 1_000_000,
  mg: 1_000,
  ug: 1,
  mcg: 1,
  µg: 1,
};

const VOLUME_TO_UL: Readonly<Record<string, number>> = {
  l: 1_000_000,
  dl: 100_000,
  cl: 10_000,
  ml: 1_000,
  ul: 1,
  µl: 1,
};

const UI_UNITS = new Set(['ui', 'u.i.', 'u.i']);

function parseFrenchNumber(raw: string): number | null {
  const cleaned = raw.replace(/[\s\u00a0]/g, '').replace(',', '.');
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function classifyUnit(unitRaw: string): { dimension: UnitDimension; factor: number; canonical: string } | null {
  const u = unitRaw.toLowerCase().trim();
  const massFactor = MASS_TO_UG[u];
  if (massFactor !== undefined) {
    return { dimension: 'mass', factor: massFactor, canonical: u === 'mcg' || u === 'ug' ? 'µg' : u };
  }
  const volFactor = VOLUME_TO_UL[u];
  if (volFactor !== undefined) {
    return { dimension: 'volume', factor: volFactor, canonical: u === 'ul' ? 'µl' : u };
  }
  if (UI_UNITS.has(u)) {
    return { dimension: 'ui', factor: 1, canonical: 'ui' };
  }
  return null;
}

/**
 * Détecte une expression de dosage dans une requête ou un libellé BDPM.
 * Retourne `null` si l'expression est ambiguë ou absente.
 */
export function parseDosageExpression(input: string): ParsedDosage | null {
  const normalized = input.toLowerCase().replace(/\u00a0/g, ' ').trim();
  if (!normalized) return null;

  // Détecte les concentrations : "1 g / 100 ml", "500 mg/5 ml", "2 %", "200 000 ui pour cent"
  if (/\d\s*%/.test(normalized) || /\bpour\s+cent\b/.test(normalized)) {
    return null;
  }

  const pattern = /(\d{1,3}(?:\s\d{3})+|\d+(?:[.,]\d+)?)\s*(kg|mg|mcg|ug|µg|gr|g|ml|cl|dl|ul|µl|l|u\.i\.?|ui)\b(?:\s*(?:\/|par|pour)\s*(\d+(?:[.,]\d+)?\s*(?:ml|cl|dl|l|g|mg|100\s*g|100\s*ml)))?/i;
  const match = pattern.exec(normalized);
  if (!match) return null;

  const value = parseFrenchNumber(match[1] ?? '');
  const unitInfo = classifyUnit(match[2] ?? '');
  if (value === null || unitInfo === null) return null;

  const perClause = match[3] ? match[3].replace(/\s+/g, ' ').trim() : null;
  const isConcentration = perClause !== null;

  return {
    value,
    unit: unitInfo.canonical,
    dimension: unitInfo.dimension,
    baseValue: Math.round(value * unitInfo.factor * 1000) / 1000,
    isConcentration,
    perClause,
  };
}

/**
 * Génère les variantes d'écriture compatibles pour une quantité discrète exacte
 * (ex. "1 g" -> ["1 g", "1000 mg", "1 000 mg"]).
 * Ne génère jamais d'équivalence pour une concentration.
 */
export function equivalentQuantityTokens(dosage: ParsedDosage): string[] {
  if (dosage.isConcentration) return [];
  const results = new Set<string>();

  if (dosage.dimension === 'mass') {
    const mg = dosage.baseValue / 1_000;
    const g = dosage.baseValue / 1_000_000;
    if (Number.isInteger(mg) && mg >= 1 && mg < 100_000) {
      results.add(`${mg} mg`);
      results.add(`${mg}mg`);
    }
    if (Number.isInteger(g) && g >= 1) {
      results.add(`${g} g`);
      results.add(`${g}g`);
    }
    if (g > 0 && g < 10 && !Number.isInteger(g)) {
      const fr = String(g).replace('.', ',');
      results.add(`${fr} g`);
    }
  } else if (dosage.dimension === 'volume') {
    const ml = dosage.baseValue / 1_000;
    const l = dosage.baseValue / 1_000_000;
    if (Number.isInteger(ml) && ml >= 1) {
      results.add(`${ml} ml`);
      results.add(`${ml}ml`);
    }
    if (Number.isInteger(l) && l >= 1) {
      results.add(`${l} l`);
    }
  }

  return Array.from(results);
}

/**
 * Vérifie si deux dosages sont strictement équivalents (même dimension,
 * même nature quantité vs concentration, même référence éventuelle).
 */
export function areDosagesCompatible(a: ParsedDosage, b: ParsedDosage): boolean {
  if (a.dimension !== b.dimension) return false;
  if (a.isConcentration !== b.isConcentration) return false;
  if (a.isConcentration && b.isConcentration) {
    return (a.perClause ?? '') === (b.perClause ?? '') && Math.abs(a.baseValue - b.baseValue) < 0.001;
  }
  return Math.abs(a.baseValue - b.baseValue) < 0.001;
}

/**
 * Vérifie si un libellé candidat est incompatible car il s'agit d'une concentration
 * alors que la requête exprime une quantité unitaire.
 */
export function isConcentrationMismatch(queryDosage: ParsedDosage, candidateLabel: string): boolean {
  if (queryDosage.isConcentration) return false;
  const candidate = parseDosageExpression(candidateLabel);
  if (!candidate) {
    // Cas "pour cent" ou "%"
    if (/\d\s*%|\bpour\s+cent\b/i.test(candidateLabel)) return true;
    return false;
  }
  return candidate.isConcentration;
}
