/**
 * Normalise un texte uniquement pour l'indexation et la recherche :
 * minuscules, suppression des accents (NFD), ponctuation remplacée par des espaces.
 * Les libellés originaux stockés et affichés ne sont jamais modifiés.
 */
export function normalizeText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function tokenize(input: string): string[] {
  const norm = normalizeText(input);
  if (!norm) return [];
  return norm.split(' ').filter((token) => token.length > 0);
}

/**
 * Distance de Damerau-Levenshtein optimale (gère insertion, suppression, substitution, transposition).
 */
export function damerauLevenshtein(a: string, b: string): number {
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;
  if (a === b) return 0;

  const prevPrev: number[] = new Array<number>(lenB + 1).fill(0);
  let prev: number[] = Array.from({ length: lenB + 1 }, (_, i) => i);
  let curr: number[] = new Array<number>(lenB + 1).fill(0);

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const chB = b.charCodeAt(j - 1);
      const cost = chA === chB ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      let val = Math.min(del, ins, sub);
      if (
        i > 1 &&
        j > 1 &&
        chA === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === chB
      ) {
        val = Math.min(val, (prevPrev[j - 2] ?? 0) + 1);
      }
      curr[j] = val;
    }
    for (let k = 0; k <= lenB; k++) {
      prevPrev[k] = prev[k] ?? 0;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lenB] ?? Math.max(lenA, lenB);
}

export function isValidIsoDate(iso: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/** Convertit JJ/MM/AAAA vers YYYY-MM-DD (ou null si vide/invalide). */
export function parseFrDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  return isValidIsoDate(iso) ? iso : null;
}

/** Convertit AAAAMMJJ vers YYYY-MM-DD (ou null si vide/invalide). */
export function parseCompactDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  return isValidIsoDate(iso) ? iso : null;
}

/** Parse YYYY-MM-DD ou JJ/MM/AAAA vers YYYY-MM-DD. */
export function parseFlexibleDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return isValidIsoDate(trimmed) ? trimmed : null;
  }
  return parseFrDate(trimmed);
}

/**
 * Convertit un prix BDPM en chaîne décimale exacte (jamais de flottant JS).
 * Gère les cas réels découverts dans CIS_CIP_bdpm.txt :
 * - "24,34" -> "24.34"
 * - "1,466,29" (virgule utilisée aussi comme séparateur de milliers) -> "1466.29"
 * - "1 466,29" -> "1466.29"
 * - "" -> null
 */
export function parseBdpmPrice(raw: string): string | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;

  // Format français classique : 24,34 ou 1234,5
  if (/^\d+,\d{1,4}$/.test(cleaned)) {
    return normalizeDecimal(cleaned.replace(',', '.'));
  }

  // Format réel BDPM >= 1 000 € : 1,466,29 ou 12,345,67
  if (/^\d{1,3}(,\d{3})+,\d{2}$/.test(cleaned)) {
    const lastComma = cleaned.lastIndexOf(',');
    const intPart = cleaned.slice(0, lastComma).replace(/,/g, '');
    const decPart = cleaned.slice(lastComma + 1);
    return `${intPart}.${decPart}`;
  }

  // Format point décimal standard
  if (/^\d+(\.\d{1,4})?$/.test(cleaned)) {
    return normalizeDecimal(cleaned);
  }

  return null;
}

function normalizeDecimal(value: string): string {
  const [intPartRaw, decPartRaw] = value.split('.');
  const intPart = (intPartRaw ?? '0').replace(/^0+(?=\d)/, '') || '0';
  if (decPartRaw === undefined) return intPart;
  const decPart = decPartRaw.length === 1 ? `${decPartRaw}0` : decPartRaw;
  return `${intPart}.${decPart}`;
}

export function normalizeReimbursementRates(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw
    .split(';')
    .map((part) => part.replace(/\s+/g, '').trim())
    .filter((part) => part.length > 0);
}

/** Décode des octets bruts en détectant strictement UTF-8 puis repli Windows-1252. */
export function decodeBdpmBytes(bytes: Uint8Array): { text: string; encoding: 'utf-8' | 'windows-1252' } {
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: utf8.replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  } catch {
    const cp1252 = new TextDecoder('windows-1252').decode(bytes);
    return { text: cp1252, encoding: 'windows-1252' };
  }
}

export function nullableText(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function splitSemicolonList(raw: string): string[] {
  return raw
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}
