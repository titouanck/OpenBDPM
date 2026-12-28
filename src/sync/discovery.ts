import {
  BDPM_DOWNLOAD_PAGE_URL,
  BDPM_ORIGIN,
  BDPM_SOURCES,
  FETCH_TIMEOUT_MS,
  MAX_FILE_BYTES,
  type BdpmSourceId,
} from '../shared/constants.js';
import { parseFrDate } from '../shared/normalize.js';

export interface DiscoveredResource {
  readonly sourceId: BdpmSourceId | null;
  readonly filename: string;
  readonly url: string;
  readonly officialDate: string | null;
  readonly declaredSizeKb: number | null;
  readonly dynamic: boolean;
}

export interface DiscoveryResult {
  readonly fetchedAt: string;
  readonly pageDate: string | null;
  readonly known: DiscoveredResource[];
  readonly unknownResources: DiscoveredResource[];
  readonly missingSources: BdpmSourceId[];
}

export function isAllowedBdpmUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.origin === BDPM_ORIGIN;
  } catch {
    return false;
  }
}

function resolveAndValidateUrl(href: string): string | null {
  try {
    const resolved = new URL(href, BDPM_DOWNLOAD_PAGE_URL).toString();
    return isAllowedBdpmUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function matchSourceId(url: string): BdpmSourceId | null {
  for (const spec of BDPM_SOURCES) {
    const path = new URL(url).pathname;
    if (path.endsWith(`/${spec.filename}`) || (spec.id === 'infos_importantes' && path.includes('CIS_InfoImportantes'))) {
      return spec.id;
    }
  }
  return null;
}

/**
 * Analyse le HTML de https://base-donnees-publique.medicaments.gouv.fr/telechargement
 * pour extraire les liens de données, dates officielles, tailles, ainsi que les
 * ressources nouvelles ou disparues.
 */
export function parseDownloadPageHtml(html: string, fetchedAt: string): DiscoveryResult {
  const pageDateMatch = /Derni[èe]re\s+mise\s+[àa]\s+jour\s+le\s+(\d{2}\/\d{2}\/\d{4})/i.exec(html);
  const pageDate = pageDateMatch ? parseFrDate(pageDateMatch[1] ?? '') : null;

  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const knownBySource = new Map<BdpmSourceId, DiscoveredResource>();
  const unknownResources: DiscoveredResource[] = [];

  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const inner = (match[2] ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const rawHref = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '') : '';
    if (!rawHref.includes('/download/')) continue;

    const url = resolveAndValidateUrl(rawHref);
    if (!url) continue;

    const pathname = new URL(url).pathname;
    // Ignore le PDF descriptif dans la détection des fichiers de données tabulés.
    if (/\.pdf$/i.test(pathname)) continue;

    const dateMatch = /Date\s+de\s+mise\s+[àa]\s+jour\s*:\s*(\d{2}\/\d{2}\/\d{4})/i.exec(inner);
    const sizeMatch = /(\d+)\s*Ko/i.exec(inner);
    const filename = pathname.split('/').pop() ?? pathname;
    const sourceId = matchSourceId(url);

    const resource: DiscoveredResource = {
      sourceId,
      filename,
      url,
      officialDate: dateMatch ? parseFrDate(dateMatch[1] ?? '') : null,
      declaredSizeKb: sizeMatch ? Number(sizeMatch[1]) : null,
      dynamic: sourceId === 'infos_importantes',
    };

    if (sourceId) {
      knownBySource.set(sourceId, resource);
    } else {
      unknownResources.push(resource);
    }
  }

  const missingSources = BDPM_SOURCES.filter((s) => !knownBySource.has(s.id)).map((s) => s.id);
  const known = BDPM_SOURCES.map((s) => knownBySource.get(s.id)).filter(
    (r): r is DiscoveredResource => r !== undefined
  );

  return {
    fetchedAt,
    pageDate,
    known,
    unknownResources,
    missingSources,
  };
}

export interface SafeFetchOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRetries?: number;
  readonly headers?: Record<string, string>;
  readonly fetchImpl?: typeof fetch;
}

export interface SafeFetchResult {
  readonly status: number;
  readonly finalUrl: string;
  readonly bytes: Uint8Array;
  readonly contentDisposition: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractFilenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = /filename\*=UTF-8''([^;\r\n]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = /filename="?([^";\r\n]+)"?/i.exec(header);
  return plainMatch?.[1]?.trim() ?? null;
}

export { extractFilenameFromDisposition };

/**
 * Télécharge une ressource BDPM en suivant uniquement les redirections HTTPS autorisées,
 * en bornant délai et taille, et en réessayant les erreurs transitoires avec backoff.
 */
export async function safeFetchBdpm(
  url: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  const maxRetries = options.maxRetries ?? 3;
  const fetchFn = options.fetchImpl ?? fetch;

  if (!isAllowedBdpmUrl(url)) {
    throw new Error(`Origine BDPM non autorisée : ${url}`);
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      let currentUrl = url;
      let response: Response | null = null;

      for (let hops = 0; hops < 5; hops++) {
        if (!isAllowedBdpmUrl(currentUrl)) {
          throw new Error(`Redirection vers une origine interdite : ${currentUrl}`);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          response = await fetchFn(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'User-Agent': 'OpenBDPM-Sync/1.0 (+https://base-donnees-publique.medicaments.gouv.fr/)',
              ...(options.headers ?? {}),
            },
          });
        } finally {
          clearTimeout(timer);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) {
            throw new Error(`Redirection HTTP ${response.status} sans en-tête Location`);
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        break;
      }

      if (!response) {
        throw new Error('Trop de redirections HTTP');
      }

      if (response.status === 304) {
        return {
          status: 304,
          finalUrl: currentUrl,
          bytes: new Uint8Array(0),
          contentDisposition: response.headers.get('content-disposition'),
          etag: response.headers.get('etag'),
          lastModified: response.headers.get('last-modified'),
        };
      }

      if (response.status >= 500 || response.status === 429) {
        throw new Error(`HTTP transitoire ${response.status}`);
      }

      if (!response.ok) {
        // Erreur définitive (404, 403...) : inutile de réessayer.
        const err = new Error(`HTTP définitif ${response.status} sur ${currentUrl}`);
        (err as Error & { fatal?: boolean }).fatal = true;
        throw err;
      }

      const contentLength = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        const err = new Error(`Taille dépassée (${contentLength} > ${maxBytes}) pour ${currentUrl}`);
        (err as Error & { fatal?: boolean }).fatal = true;
        throw err;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        const buf = new Uint8Array(await response.arrayBuffer());
        if (buf.byteLength > maxBytes) {
          throw new Error(`Taille dépassée (${buf.byteLength} > ${maxBytes})`);
        }
        return {
          status: response.status,
          finalUrl: currentUrl,
          bytes: buf,
          contentDisposition: response.headers.get('content-disposition'),
          etag: response.headers.get('etag'),
          lastModified: response.headers.get('last-modified'),
        };
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          const err = new Error(`Taille dépassée en flux (> ${maxBytes} octets)`);
          (err as Error & { fatal?: boolean }).fatal = true;
          throw err;
        }
        chunks.push(value);
      }

      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return {
        status: response.status,
        finalUrl: currentUrl,
        bytes: combined,
        contentDisposition: response.headers.get('content-disposition'),
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
      };
    } catch (err) {
      lastError = err;
      if ((err as { fatal?: boolean }).fatal || attempt === maxRetries) {
        throw err;
      }
      const delayMs = 500 * Math.pow(2, attempt);
      await sleep(delayMs);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
