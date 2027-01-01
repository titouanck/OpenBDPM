/**
 * Reconnaissance prudente des dosages et unités.
 * Règle métier stricte :
 * - On ne rapproche "1 g" et "1 000 mg" QUE si la dimension (masse/volume/ui)
 *   et le type (quantité unitaire vs concentration) sont identiques.
 * - On ne confond jamais une concentration (ex. "1 g / 100 ml", "5 %") avec une quantité ("1 g").
 */

export type UnitDimension = 'mass' | 'volume' | 'ui' | 'percent';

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
  const u = unitRaw.toLowerCase().trim().replace('μ', 'µ').replace(/^microgrammes?$/, 'µg');
  if (u === '%') return { dimension: 'percent', factor: 1, canonical: '%' };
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

// Le dénominateur fait partie de la mesure. Ne jamais le traiter comme un
// second dosage indépendant, y compris lorsque le « 1 » est implicite (/mL).
const MEASURE = /(\d{1,3}(?:\s\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)\s*((?:kg|mg|mcg|ug|[µμ]g|microgrammes?|gr|g|ml|cl|dl|ul|[µμ]l|l|u\.i|ui)\b\.?|%)(?:\s*(?:\/|par\b|pour\b)\s*(?:(\d+(?:[.,]\d+)?)\s*)?(ml|cl|dl|l|mg|g|kg|[µμ]l|h|min|dose|heure|jour)\b)?/gi;

export function extractDosages(input: string): { text: string; dosages: ParsedDosage[] } {
  const dosages: ParsedDosage[] = [];
  const text = input.replace(MEASURE, (raw, amount: string, unit: string, perAmount?: string, perUnit?: string) => {
    const value = parseFrenchNumber(amount);
    const info = classifyUnit(unit.replace(/\.$/, ''));
    if (!value || !info) return raw;
    const perClause = perUnit
      ? (perAmount ?? '1').replace(',', '.') + ' ' + perUnit.toLowerCase().replace('μ', 'µ')
      : null;
    dosages.push({
      value, unit: info.canonical, dimension: info.dimension,
      baseValue: value * info.factor,
      isConcentration: perClause !== null || info.dimension === 'percent',
      perClause,
    });
    return ' ';
  });
  return { text, dosages };
}

export function parseDosageExpression(input: string): ParsedDosage | null {
  return extractDosages(input).dosages[0] ?? null;
}

/**
 * Clé canonique pour l'index inversé `search_tokens` (kind = 4).
 * Permet de retrouver exactement "1 g", "1000 mg" ou "1 g / 100 ml" sans LIKE.
 */
export function dosageIndexToken(dosage: ParsedDosage): string {
  const base = Number(dosage.baseValue.toPrecision(12));
  const suffix = dosage.isConcentration ? (dosage.perClause ?? '%') : '';
  return `=d:${dosage.dimension}:${base}:${suffix}`;
}

/** Préfiltre SQL uniquement. La vérification finale porte sur le libellé original. */
export function equivalentQuantityTokens(dosage: ParsedDosage): string[] {
  const results = new Set<string>();
  function add(value: number, unit: string) {
    const number = String(Number(value.toPrecision(14)));
    const grouped = number.replace(/^(\d+)(\d{3})$/, '$1 $2');
    for (const n of [number, grouped]) {
      results.add(n + ' ' + unit);
      results.add(n + unit);
    }
  }
  if (dosage.dimension === 'mass') {
    add(dosage.baseValue / 1000, 'mg');
    add(dosage.baseValue / 1e6, 'g');
    add(dosage.baseValue / 1e9, 'kg');
    for (const unit of ['microgramme', 'µg', 'ug', 'mcg']) add(dosage.baseValue, unit);
  } else if (dosage.dimension === 'volume') {
    for (const [unit, factor] of Object.entries(VOLUME_TO_UL)) add(dosage.baseValue / factor, unit);
  } else if (dosage.dimension === 'ui') {
    add(dosage.value, 'ui');
    add(dosage.value, 'u.i');
  } else {
    add(dosage.value, '%');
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
  return a.perClause === b.perClause &&
    Math.abs(a.baseValue - b.baseValue) <= Number.EPSILON * Math.max(a.baseValue, b.baseValue);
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
