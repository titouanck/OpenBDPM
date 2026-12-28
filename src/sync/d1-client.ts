import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type SqlParam = string | number | null;

export interface SqlStatement {
  readonly sql: string;
  readonly params?: readonly SqlParam[];
}

export interface DbMetrics {
  rowsWritten: number;
  rowsRead: number;
}

export interface SyncDb {
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  execute(sql: string, params?: readonly SqlParam[]): Promise<{ changes: number }>;
  batch(statements: readonly SqlStatement[]): Promise<void>;
  getMetrics(): DbMetrics;
  resetMetrics(): void;
  close(): void;
}

/**
 * Estime prudemment les écritures facturées par D1 (ligne + 1 écriture par index secondaire).
 * Utilisé en local pour simuler fidèlement le budget D1 Free (100 000 écritures/jour).
 */
function estimateD1Writes(sql: string, changes: number): number {
  if (changes <= 0) return 0;
  const upper = sql.trimStart().toUpperCase();
  if (upper.startsWith('INSERT') || upper.startsWith('REPLACE')) {
    const lower = sql.toLowerCase();
    let indexFactor = 1;
    if (lower.includes('into medicament_fiches')) indexFactor = 2; // table + idx_fiches_denom
    else if (lower.includes('into presentations')) indexFactor = 3; // table + cis + cip7
    else if (lower.includes('into medicament_substances')) indexFactor = 2;
    else if (lower.includes('into medicament_voies')) indexFactor = 2;
    else if (lower.includes('into disponibilites')) indexFactor = 2;
    else if (lower.includes('into generiques')) indexFactor = 2;
    else if (lower.includes('into avis_has')) indexFactor = 2;
    else if (lower.includes('into infos_importantes')) indexFactor = 2;
    else if (lower.includes('into search_terms')) indexFactor = 2;
    else if (lower.includes('into changes')) indexFactor = 3;
    return changes * indexFactor;
  }
  if (upper.startsWith('UPDATE') || upper.startsWith('DELETE')) {
    return changes;
  }
  return 0;
}

/**
 * Adaptateur SQLite local via `node:sqlite` (Node >= 22.13 / v26).
 * Compatible avec la base locale créée par `wrangler d1 migrations apply --local`.
 */
export class LocalSqliteDb implements SyncDb {
  private readonly db: DatabaseSync;
  private metrics: DbMetrics = { rowsWritten: 0, rowsRead: 0 };

  constructor(sqlitePath: string) {
    this.db = new DatabaseSync(sqlitePath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = []
  ): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...(params as SQLInputValue[])) as unknown as T[];
    this.metrics.rowsRead += Math.max(1, rows.length);
    return rows;
  }

  async execute(sql: string, params: readonly SqlParam[] = []): Promise<{ changes: number }> {
    const stmt = this.db.prepare(sql);
    const result = stmt.run(...(params as SQLInputValue[]));
    const changes = Number(result.changes ?? 0);
    this.metrics.rowsWritten += estimateD1Writes(sql, changes);
    return { changes };
  }

  async batch(statements: readonly SqlStatement[]): Promise<void> {
    if (statements.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const item of statements) {
        const stmt = this.db.prepare(item.sql);
        const result = stmt.run(...((item.params ?? []) as SQLInputValue[]));
        const changes = Number(result.changes ?? 0);
        this.metrics.rowsWritten += estimateD1Writes(item.sql, changes);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  execRaw(sql: string): void {
    this.db.exec(sql);
  }

  getMetrics(): DbMetrics {
    return { ...this.metrics };
  }

  resetMetrics(): void {
    this.metrics = { rowsWritten: 0, rowsRead: 0 };
  }

  close(): void {
    this.db.close();
  }
}

export interface D1HttpConfig {
  readonly accountId: string;
  readonly databaseId: string;
  readonly apiToken: string;
  readonly fetchImpl?: typeof fetch;
}

interface D1QueryResponse<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result?: Array<{
    success: boolean;
    results?: T[];
    meta?: {
      changes?: number;
      rows_read?: number;
      rows_written?: number;
    };
  }>;
}

const MAX_D1_BOUND_PARAMS = 95;
const D1_INSERT_RE = /^(INSERT(?:\s+OR\s+IGNORE)?\s+INTO\s+\w+\s*\([^)]+\)\s*VALUES\s*)(\((?:\?\s*,\s*)*\?\))$/i;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Regroupe les INSERT consécutifs identiques en requêtes multi-lignes paramétrées
 * respectant la limite de paramètres liés par requête de l'API HTTP Cloudflare D1.
 */
export function groupD1Statements(statements: readonly SqlStatement[]): SqlStatement[] {
  const out: SqlStatement[] = [];
  let i = 0;
  while (i < statements.length) {
    const current = statements[i]!;
    const trimmed = current.sql.trim();
    const match = D1_INSERT_RE.exec(trimmed);
    const params = current.params ?? [];
    if (!match || params.length === 0) {
      out.push({ sql: trimmed, params });
      i++;
      continue;
    }

    const prefix = match[1]!;
    const tuple = match[2]!;
    const paramsPerRow = params.length;
    const maxRows = Math.max(1, Math.floor(MAX_D1_BOUND_PARAMS / paramsPerRow));
    const mergedParams: SqlParam[] = [...params];
    let rowCount = 1;
    i++;

    while (i < statements.length && rowCount < maxRows) {
      const next = statements[i]!;
      const nextParams = next.params ?? [];
      if (next.sql.trim() !== trimmed || nextParams.length !== paramsPerRow) {
        break;
      }
      mergedParams.push(...nextParams);
      rowCount++;
      i++;
    }

    const tuples = Array.from({ length: rowCount }, () => tuple).join(', ');
    out.push({ sql: `${prefix}${tuples}`, params: mergedParams });
  }
  return out;
}

/**
 * Adaptateur API HTTPS Cloudflare D1 (utilisé depuis Google Cloud Run Jobs).
 * Suit les métriques réelles `meta.rows_written` et `meta.rows_read` renvoyées par Cloudflare.
 * Envoie toujours un objet `{ sql, params }` (l'endpoint `/query` refuse les tableaux JSON).
 */
export class CloudflareD1HttpDb implements SyncDb {
  private readonly endpoint: string;
  private readonly apiToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly concurrency: number;
  private metrics: DbMetrics = { rowsWritten: 0, rowsRead: 0 };

  constructor(config: D1HttpConfig & { readonly concurrency?: number }) {
    this.endpoint = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${config.databaseId}/query`;
    this.apiToken = config.apiToken;
    this.fetchFn = config.fetchImpl ?? fetch;
    this.concurrency = Math.max(1, config.concurrency ?? 4);
  }

  private async postQuery<T>(sql: string, params: readonly SqlParam[]): Promise<{
    rows: T[];
    changes: number;
  }> {
    const maxRetries = 3;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await this.fetchFn(this.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ sql, params }),
        });

        if (res.status === 429 || res.status >= 500) {
          throw new Error(`HTTP transitoire D1 ${res.status}`);
        }
        if (!res.ok) {
          const err = new Error(`Erreur API D1 HTTP ${res.status}`);
          (err as Error & { fatal?: boolean }).fatal = true;
          throw err;
        }
        const payload = (await res.json()) as D1QueryResponse<T>;
        if (!payload.success || !payload.result?.[0]?.success) {
          const msg = payload.errors?.map((e) => e.message).join('; ') || 'Échec requête D1';
          const err = new Error(`Erreur D1 : ${msg}`);
          (err as Error & { fatal?: boolean }).fatal = true;
          throw err;
        }
        const first = payload.result[0];
        this.metrics.rowsRead += first.meta?.rows_read ?? 0;
        this.metrics.rowsWritten += first.meta?.rows_written ?? 0;
        return {
          rows: first.results ?? [],
          changes: first.meta?.changes ?? 0,
        };
      } catch (err) {
        lastError = err;
        if ((err as { fatal?: boolean }).fatal || attempt === maxRetries) {
          throw err;
        }
        await sleepMs(250 * Math.pow(2, attempt));
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = []
  ): Promise<T[]> {
    const { rows } = await this.postQuery<T>(sql, params);
    return rows;
  }

  async execute(sql: string, params: readonly SqlParam[] = []): Promise<{ changes: number }> {
    const { changes } = await this.postQuery(sql, params);
    return { changes };
  }

  async batch(statements: readonly SqlStatement[]): Promise<void> {
    if (statements.length === 0) return;
    const grouped = groupD1Statements(statements);
    for (let i = 0; i < grouped.length; i += this.concurrency) {
      const slice = grouped.slice(i, i + this.concurrency);
      await Promise.all(slice.map((s) => this.postQuery(s.sql, s.params ?? [])));
    }
  }

  getMetrics(): DbMetrics {
    return { ...this.metrics };
  }

  resetMetrics(): void {
    this.metrics = { rowsWritten: 0, rowsRead: 0 };
  }

  close(): void {
    // Aucune connexion persistante en HTTP.
  }
}
