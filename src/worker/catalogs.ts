import { catalogR2Key, type CatalogName } from '../shared/constants.js';

let cachedRev: number | null = null;
let ramCache = new Map<CatalogName, unknown>();
const inFlight = new Map<string, Promise<unknown | null>>();

export function clearCatalogCache(): void {
  cachedRev = null;
  ramCache.clear();
  inFlight.clear();
}

function getEdgeCache(): Cache | null {
  return typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
}

function catalogCacheRequest(rev: number, name: CatalogName): Request {
  return new Request(`https://openbdpm-internal.cache/${catalogR2Key(rev, name)}`, { method: 'GET' });
}

/**
 * Charge un catalogue JSON pré-agrégé depuis R2 avec cache 2 niveaux :
 * 1) RAM d'isolat (une seule révision active gardée en mémoire, < 2 Mo)
 * 2) Cache Edge Cloudflare (`caches.default`) lorsque `useEdgeCache` est actif
 * 3) Lecture R2 avec déduplication des requêtes simultanées
 */
export async function loadCatalog<T>(
  storage: R2Bucket,
  rev: number,
  name: CatalogName,
  useEdgeCache: boolean,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<T | null> {
  if (cachedRev === rev && ramCache.has(name)) {
    return ramCache.get(name) as T;
  }

  const key = `${rev}:${name}`;
  const existing = inFlight.get(key);
  if (existing) {
    return (await existing) as T | null;
  }

  const promise = (async (): Promise<T | null> => {
    const cache = useEdgeCache ? getEdgeCache() : null;
    const cacheReq = catalogCacheRequest(rev, name);

    if (cache) {
      const hit = await cache.match(cacheReq);
      if (hit) {
        const parsed = (await hit.json()) as T;
        if (cachedRev !== rev) {
          cachedRev = rev;
          ramCache = new Map();
        }
        ramCache.set(name, parsed);
        return parsed;
      }
    }

    const obj = await storage.get(catalogR2Key(rev, name));
    if (!obj) return null;

    const text = await obj.text();
    const parsed = JSON.parse(text) as T;

    if (cache) {
      const resp = new Response(text, {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
        },
      });
      const putPromise = cache.put(cacheReq, resp);
      if (waitUntil) {
        try {
          waitUntil(putPromise);
        } catch {
          // ignore si executionCtx absent (tests)
        }
      } else {
        await putPromise.catch(() => {});
      }
    }

    if (cachedRev !== rev) {
      cachedRev = rev;
      ramCache = new Map();
    }
    ramCache.set(name, parsed);
    return parsed;
  })();

  inFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(key);
  }
}
