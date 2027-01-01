import type { SyncDb } from './d1-client.js';

export type GuardMode = 'normal' | 'degraded_readonly';

export interface ServiceGuardState {
  readonly mode: GuardMode;
  readonly reason: string | null;
  readonly d1RowsRead24h: number | null;
  readonly d1RowsReadMonth: number | null;
  readonly checkedAt: string | null;
  readonly updatedAt: string;
}

export interface D1GuardCheckOptions {
  readonly db: SyncDb;
  readonly accountId: string;
  readonly databaseId: string;
  readonly apiToken: string;
  readonly dailyReadThreshold?: number;
  readonly monthlyReadThreshold?: number;
  readonly alertWebhookUrl?: string;
  readonly now?: Date;
  readonly fetchImpl?: typeof fetch;
}

export interface D1GuardCheckResult {
  readonly checked: boolean;
  readonly skippedReason?: string;
  readonly triggered: boolean;
  readonly mode: GuardMode;
  readonly d1RowsRead24h: number | null;
  readonly d1RowsReadMonth: number | null;
  readonly reason: string | null;
}

export const DEFAULT_DAILY_READ_THRESHOLD = 500_000_000;
export const DEFAULT_MONTHLY_READ_THRESHOLD = 18_000_000_000;

export async function getServiceGuard(db: SyncDb): Promise<ServiceGuardState> {
  const rows = await db.query<{
    mode: string;
    reason: string | null;
    d1_rows_read_24h: number | null;
    d1_rows_read_month: number | null;
    checked_at: string | null;
    updated_at: string;
  }>(
    `SELECT mode, reason, d1_rows_read_24h, d1_rows_read_month, checked_at, updated_at
     FROM service_guard WHERE id = 1`
  );
  const row = rows[0];
  if (!row) {
    return {
      mode: 'normal',
      reason: null,
      d1RowsRead24h: null,
      d1RowsReadMonth: null,
      checkedAt: null,
      updatedAt: '1970-01-01T00:00:00.000Z',
    };
  }
  return {
    mode: row.mode === 'degraded_readonly' ? 'degraded_readonly' : 'normal',
    reason: row.reason ?? null,
    d1RowsRead24h: row.d1_rows_read_24h ?? null,
    d1RowsReadMonth: row.d1_rows_read_month ?? null,
    checkedAt: row.checked_at ?? null,
    updatedAt: row.updated_at,
  };
}

export async function setServiceGuard(
  db: SyncDb,
  state: {
    mode: GuardMode;
    reason: string | null;
    d1RowsRead24h?: number | null;
    d1RowsReadMonth?: number | null;
    checkedAt?: string | null;
    nowIso?: string;
  }
): Promise<void> {
  const updatedAt = state.nowIso ?? new Date().toISOString();
  await db.execute(
    `INSERT INTO service_guard (id, mode, reason, d1_rows_read_24h, d1_rows_read_month, checked_at, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       mode = excluded.mode,
       reason = excluded.reason,
       d1_rows_read_24h = COALESCE(excluded.d1_rows_read_24h, service_guard.d1_rows_read_24h),
       d1_rows_read_month = COALESCE(excluded.d1_rows_read_month, service_guard.d1_rows_read_month),
       checked_at = COALESCE(excluded.checked_at, service_guard.checked_at),
       updated_at = excluded.updated_at`,
    [
      state.mode,
      state.reason,
      state.d1RowsRead24h ?? null,
      state.d1RowsReadMonth ?? null,
      state.checkedAt ?? null,
      updatedAt,
    ]
  );
}

interface GraphQlAnalyticsResponse {
  data?: {
    viewer?: {
      accounts?: Array<{
        last24h?: Array<{ sum?: { rowsRead?: number } }>;
        monthToDate?: Array<{ sum?: { rowsRead?: number } }>;
      }>;
    };
  };
  errors?: Array<{ message?: string }>;
}

const D1_ANALYTICS_QUERY = `
query D1Usage($accountTag: string!, $databaseId: string!, $since24h: Time!, $sinceMonth: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      last24h: d1AnalyticsAdaptiveGroups(
        limit: 1000
        filter: { databaseId: $databaseId, datetime_geq: $since24h }
      ) {
        sum { rowsRead }
      }
      monthToDate: d1AnalyticsAdaptiveGroups(
        limit: 1000
        filter: { databaseId: $databaseId, datetime_geq: $sinceMonth }
      ) {
        sum { rowsRead }
      }
    }
  }
}`.trim();

function sumRowsRead(groups?: Array<{ sum?: { rowsRead?: number } }>): number {
  if (!groups) return 0;
  let total = 0;
  for (const g of groups) {
    const val = Number(g.sum?.rowsRead ?? 0);
    if (Number.isFinite(val)) total += val;
  }
  return total;
}

/**
 * Interroge l'API Cloudflare GraphQL Analytics pour surveiller les lectures D1.
 * Si un seuil est franchi, active `service_guard.mode = 'degraded_readonly'`
 * et envoie éventuellement un webhook d'alerte. Ne bloque jamais la synchro en cas d'erreur 401/403/réseau.
 */
export async function checkD1UsageGuard(opts: D1GuardCheckOptions): Promise<D1GuardCheckResult> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const since24h = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const sinceMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0)).toISOString();
  const dailyThreshold = opts.dailyReadThreshold ?? DEFAULT_DAILY_READ_THRESHOLD;
  const monthlyThreshold = opts.monthlyReadThreshold ?? DEFAULT_MONTHLY_READ_THRESHOLD;
  const fetchFn = opts.fetchImpl ?? fetch;

  const current = await getServiceGuard(opts.db);

  let payload: GraphQlAnalyticsResponse;
  try {
    const res = await fetchFn('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: D1_ANALYTICS_QUERY,
        variables: {
          accountTag: opts.accountId,
          databaseId: opts.databaseId,
          since24h,
          sinceMonth,
        },
      }),
    });

    if (!res.ok) {
      console.warn(JSON.stringify({ event: 'd1_guard_skipped', reason: `HTTP_${res.status}` }));
      return {
        checked: false,
        skippedReason: `HTTP_${res.status}`,
        triggered: false,
        mode: current.mode,
        d1RowsRead24h: current.d1RowsRead24h,
        d1RowsReadMonth: current.d1RowsReadMonth,
        reason: current.reason,
      };
    }

    payload = (await res.json()) as GraphQlAnalyticsResponse;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(JSON.stringify({ event: 'd1_guard_skipped', reason: 'NETWORK_ERROR', message }));
    return {
      checked: false,
      skippedReason: 'NETWORK_ERROR',
      triggered: false,
      mode: current.mode,
      d1RowsRead24h: current.d1RowsRead24h,
      d1RowsReadMonth: current.d1RowsReadMonth,
      reason: current.reason,
    };
  }

  if (payload.errors?.length || !payload.data?.viewer?.accounts?.[0]) {
    console.warn(JSON.stringify({
      event: 'd1_guard_skipped',
      reason: payload.errors?.length ? 'GRAPHQL_ERROR' : 'EMPTY_ACCOUNT_DATA',
    }));
    return {
      checked: false,
      skippedReason: payload.errors?.length ? 'GRAPHQL_ERROR' : 'EMPTY_ACCOUNT_DATA',
      triggered: false,
      mode: current.mode,
      d1RowsRead24h: current.d1RowsRead24h,
      d1RowsReadMonth: current.d1RowsReadMonth,
      reason: current.reason,
    };
  }

  const account = payload.data.viewer.accounts[0];
  const rows24h = sumRowsRead(account.last24h);
  const rowsMonth = sumRowsRead(account.monthToDate);

  const exceededDaily = rows24h >= dailyThreshold;
  const exceededMonthly = rowsMonth >= monthlyThreshold;
  const triggered = exceededDaily || exceededMonthly;

  let nextMode: GuardMode = current.mode;
  let nextReason: string | null = current.reason;
  if (triggered) {
    nextMode = 'degraded_readonly';
    const reasons: string[] = [];
    if (exceededDaily) reasons.push(`24h: ${rows24h} >= ${dailyThreshold}`);
    if (exceededMonthly) reasons.push(`mois: ${rowsMonth} >= ${monthlyThreshold}`);
    nextReason = `Seuil de lectures D1 dépassé (${reasons.join(', ')})`;
  }

  await setServiceGuard(opts.db, {
    mode: nextMode,
    reason: nextReason,
    d1RowsRead24h: rows24h,
    d1RowsReadMonth: rowsMonth,
    checkedAt: nowIso,
    nowIso,
  });

  if (triggered) {
    const event = {
      event: 'd1_guard_triggered',
      mode: nextMode,
      reason: nextReason,
      d1RowsRead24h: rows24h,
      d1RowsReadMonth: rowsMonth,
      checkedAt: nowIso,
    };
    console.warn(JSON.stringify(event));

    if (opts.alertWebhookUrl) {
      try {
        await fetchFn(opts.alertWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(event),
        });
      } catch (err) {
        console.warn(JSON.stringify({
          event: 'd1_guard_webhook_failed',
          message: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  }

  return {
    checked: true,
    triggered,
    mode: nextMode,
    d1RowsRead24h: rows24h,
    d1RowsReadMonth: rowsMonth,
    reason: nextReason,
  };
}
