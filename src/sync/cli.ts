import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseAllBdpmFiles } from '../shared/bdpm-parsers.js';
import { BDPM_SOURCES } from '../shared/constants.js';
import { CloudflareD1HttpDb, LocalSqliteDb, type SyncDb } from './d1-client.js';
import { rollbackRelease, runSync } from './engine.js';
import {
  checkD1UsageGuard,
  DEFAULT_DAILY_READ_THRESHOLD,
  DEFAULT_MONTHLY_READ_THRESHOLD,
  getServiceGuard,
  setServiceGuard,
} from './guard.js';
import { LocalFsStorage, R2S3Storage, type ObjectStorage } from './storage.js';
import { validateDataset } from './validation.js';

function findLocalWranglerSqlite(): string | null {
  const explicit = process.env.LOCAL_D1_SQLITE_PATH?.trim();
  if (explicit) return explicit;
  const dir = '.wrangler/state/v3/d1/miniflare-D1DatabaseObject';
  try {
    const entries = readdirSync(dir)
      .filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite')
      .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const entry of entries) {
      // Wrangler peut laisser plusieurs bases locales, dont une sans migrations.
      const candidate = new DatabaseSync(entry.path, { readOnly: true });
      try {
        if (candidate.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='active_pointer'").get()) {
          return entry.path;
        }
      } finally {
        candidate.close();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function createDb(): SyncDb {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_D1_API_TOKEN?.trim();
  if (accountId && databaseId && apiToken) {
    return new CloudflareD1HttpDb({ accountId, databaseId, apiToken });
  }
  const sqlitePath = findLocalWranglerSqlite();
  if (!sqlitePath) {
    throw new Error(
      'Base D1 locale introuvable. Exécutez d’abord `npm run db:migrate:local` ou renseignez CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_D1_DATABASE_ID / CLOUDFLARE_D1_API_TOKEN.'
    );
  }
  return new LocalSqliteDb(sqlitePath);
}

function createStorage(): ObjectStorage {
  const endpoint = process.env.R2_ENDPOINT?.trim();
  const bucket = process.env.R2_BUCKET?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    return new R2S3Storage({ endpoint, bucket, accessKeyId, secretAccessKey });
  }
  return new LocalFsStorage(process.env.LOCAL_STORAGE_DIR?.trim() || '.bdpm-data/r2');
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'sync';

  if (command === 'audit') {
    const rawDir = process.env.LOCAL_RAW_DIR?.trim() || '.bdpm-data/raw';
    const files = {} as Record<typeof BDPM_SOURCES[number]['id'], Uint8Array>;
    for (const spec of BDPM_SOURCES) {
      const buf = readFileSync(join(rawDir, spec.filename));
      files[spec.id] = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const parsed = parseAllBdpmFiles(files);
    const validation = validateDataset(parsed, null);
    const summary = BDPM_SOURCES.map((spec) => {
      const r = parsed[spec.id];
      return {
        fichier: spec.filename,
        encodage: r.encoding,
        lignesLues: r.readLines,
        vides: r.emptyLines,
        doublons: r.duplicateLines,
        rejetees: r.rejectedLines,
        publiees: r.parsedRows,
        avertissements: r.warnings.length,
      };
    });
    console.log(JSON.stringify({ ok: validation.ok, summary, anomalies: validation.anomalies }, null, 2));
    process.exit(validation.ok ? 0 : 1);
  }

  const db = createDb();
  try {
    if (command === 'status') {
      const pointer = await db.query('SELECT * FROM active_pointer WHERE id = 1');
      const state = await db.query('SELECT * FROM sync_state WHERE id = 1');
      const usage = await db.query('SELECT * FROM d1_usage_daily ORDER BY day DESC LIMIT 7');
      const runs = await db.query('SELECT run_id, mode, status, rev, started_at, finished_at, rows_written, rows_read FROM sync_runs ORDER BY started_at DESC LIMIT 10');
      console.log(JSON.stringify({ pointer: pointer[0], state: state[0], usage, recentRuns: runs }, null, 2));
      return;
    }

    if (command === 'rollback') {
      const result = await rollbackRelease(db);
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.ok ? 0 : 1);
    }

    if (command === 'guard') {
      const sub = process.argv[3] ?? 'status';
      if (sub === 'status') {
        console.log(JSON.stringify(await getServiceGuard(db), null, 2));
        return;
      }
      if (sub === 'normal') {
        await setServiceGuard(db, { mode: 'normal', reason: null });
        console.log(JSON.stringify(await getServiceGuard(db), null, 2));
        return;
      }
      if (sub === 'degraded') {
        const reason = process.argv.slice(4).join(' ').trim() || 'Activation manuelle du mode protection';
        await setServiceGuard(db, { mode: 'degraded_readonly', reason });
        console.log(JSON.stringify(await getServiceGuard(db), null, 2));
        return;
      }
      console.error(`Sous-commande guard inconnue : ${sub}. Attendu : status | normal | degraded [raison]`);
      process.exit(1);
    }

    if (command !== 'sync' && command !== 'replay') {
      console.error(`Commande inconnue : ${command}. Attendu : sync | replay | rollback | status | guard | audit`);
      process.exit(1);
    }

    const storage = createStorage();
    if ((db instanceof CloudflareD1HttpDb) !== (storage instanceof R2S3Storage)) {
      throw new Error('Configuration incomplète. D1 et R2 doivent tous deux être locaux ou distants.');
    }
    const result = await runSync({
      mode: command === 'replay' ? 'replay' : 'online',
      db,
      storage,
      localRawDir: process.env.LOCAL_RAW_DIR?.trim() || '.bdpm-data/raw',
      dailyWriteBudget: numEnv('D1_DAILY_WRITE_BUDGET', 85_000),
      dailyReadBudget: numEnv('D1_DAILY_READ_BUDGET', 4_000_000),
      maxRunDurationMs: numEnv('MAX_RUN_DURATION_MS', 150_000),
      lockTtlMs: numEnv('SYNC_LOCK_TTL_MS', 600_000),
      staticRevalidateIntervalMs: numEnv('STATIC_REVALIDATE_INTERVAL_MS', 86_400_000),
    });

    console.log(
      JSON.stringify(
        {
          runId: result.runId,
          status: result.status,
          rev: result.rev,
          rowsWritten: result.rowsWritten,
          rowsRead: result.rowsRead,
          filesChecked: result.filesChecked,
          filesChanged: result.filesChanged,
          resumedFromCursor: result.resumedFromCursor ?? false,
          anomalies: result.anomalies.length,
          message: result.message,
        },
        null,
        2
      )
    );

    if (
      command === 'sync' &&
      db instanceof CloudflareD1HttpDb &&
      process.env.D1_GUARD_ENABLED !== 'false'
    ) {
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
      const databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID?.trim();
      const apiToken = process.env.CLOUDFLARE_D1_API_TOKEN?.trim();
      if (accountId && databaseId && apiToken) {
        const guardResult = await checkD1UsageGuard({
          db,
          accountId,
          databaseId,
          apiToken,
          dailyReadThreshold: numEnv('D1_GUARD_DAILY_READ_THRESHOLD', DEFAULT_DAILY_READ_THRESHOLD),
          monthlyReadThreshold: numEnv('D1_GUARD_MONTHLY_READ_THRESHOLD', DEFAULT_MONTHLY_READ_THRESHOLD),
          alertWebhookUrl: process.env.D1_GUARD_ALERT_WEBHOOK_URL?.trim() || undefined,
        });
        console.log(JSON.stringify({ event: 'd1_guard_check', ...guardResult }));
      }
    }

    if (result.status === 'failed') {
      process.exit(1);
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ level: 'error', message: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
