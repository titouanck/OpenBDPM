import type { SafeLink } from './types.js';

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  eacute: 'é',
  egrave: 'è',
  ecirc: 'ê',
  euml: 'ë',
  agrave: 'à',
  acirc: 'â',
  auml: 'ä',
  ccedil: 'ç',
  icirc: 'î',
  iuml: 'ï',
  ocirc: 'ô',
  ouml: 'ö',
  ugrave: 'ù',
  ucirc: 'û',
  uuml: 'ü',
  oelig: 'œ',
  aelig: 'æ',
  Eacute: 'É',
  Egrave: 'È',
  Ecirc: 'Ê',
  Agrave: 'À',
  Ccedil: 'Ç',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  laquo: '«',
  raquo: '»',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  deg: '°',
  micro: 'µ',
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

/**
 * Retourne l'URL si elle est strictement http:// ou https:// et valide,
 * sinon null (rejette javascript:, data:, vbscript:, file:, etc.).
 */
export function sanitizeUrl(rawUrl: string): string | null {
  const decoded = decodeHtmlEntities(rawUrl).trim();
  if (!decoded) return null;
  try {
    const parsed = new URL(decoded);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Assainit un champ HTML provenant de CIS_InfoImportantes.txt.
 * - Conserve le texte lisible sans aucune balise HTML active.
 * - Supprime complètement les blocs <script>, <style>, <iframe>, <object>, <embed>.
 * - Extrait uniquement les liens <a href="..."> utilisant http(s).
 * Le contenu original brut reste conservé dans R2.
 */
export function sanitizeInfoImportanteHtml(rawHtml: string): {
  texteBrut: string;
  liens: SafeLink[];
} {
  // Supprime d'abord les éléments actifs et leur contenu.
  const withoutDangerousBlocks = rawHtml.replace(
    /<(script|style|iframe|object|embed|svg|math)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ' '
  );

  const liens: SafeLink[] = [];
  const seenUrls = new Set<string>();

  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(withoutDangerousBlocks)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const rawHref = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '') : '';
    const safeUrl = sanitizeUrl(rawHref);
    const label = decodeHtmlEntities(inner.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (safeUrl && !seenUrls.has(safeUrl)) {
      seenUrls.add(safeUrl);
      liens.push({ texte: label || safeUrl, url: safeUrl });
    }
  }

  // Transforme les sauts de ligne HTML en espaces avant suppression des balises.
  const stripped = withoutDangerousBlocks
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|tr)>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');

  const texteBrut = decodeHtmlEntities(stripped)
    .replace(/\s+/g, ' ')
    .trim();

  return { texteBrut, liens };
}
