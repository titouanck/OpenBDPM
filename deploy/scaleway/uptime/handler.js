const DEFAULT_TARGET_URL = 'https://openbdpm.korch.app/v1/status';
const DEFAULT_FROM_EMAIL = 'noreply@korch.app';
const DEFAULT_TO_EMAIL = 'alerts@korch.app';
const PROBE_TIMEOUT_MS = 15_000;
const D1_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 3_000;
const RETENTION_DAYS = 35;
const FALLBACK_COOLDOWN_MS = 30 * 60_000;

let lastFallbackAlertAtMs = 0;

export function resetFallbackAlertCooldownForTests() {
  lastFallbackAlertAtMs = 0;
}

function formatParisTime(ms) {
  return new Intl.DateTimeFormat('fr-FR', {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: 'Europe/Paris',
  }).format(new Date(ms));
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} min ${secs} s` : `${mins} min`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} h ${remMins} min` : `${hours} h`;
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function probeStatus(fetchImpl, targetUrl) {
  const started = Date.now();
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      targetUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'OpenBDPM-UptimeMonitor/1.0',
          'Cache-Control': 'no-cache',
        },
      },
      PROBE_TIMEOUT_MS
    );
    const latencyMs = Date.now() - started;
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const apiState = body?.data?.etat ?? null;
    const versionActive = body?.data?.versionActive ?? null;
    const ok = res.status === 200 && apiState === 'ok';
    let errorMessage = null;
    if (!ok) {
      if (res.status !== 200) errorMessage = `HTTP ${res.status}`;
      else if (apiState) errorMessage = `État API : ${apiState}`;
      else errorMessage = 'Réponse JSON invalide ou état manquant';
    }
    return { ok, httpStatus: res.status, apiState, versionActive, latencyMs, errorMessage };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      apiState: null,
      versionActive: null,
      latencyMs: Date.now() - started,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

async function queryD1(fetchImpl, env, sql, params = []) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const databaseId = env.CLOUDFLARE_D1_DATABASE_ID;
  const token = env.CLOUDFLARE_D1_API_TOKEN;
  if (!accountId || !databaseId || !token) {
    throw new Error('Configuration D1 manquante');
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const res = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    },
    D1_TIMEOUT_MS
  );
  if (!res.ok) {
    throw new Error(`D1 HTTP ${res.status}`);
  }
  const payload = await res.json();
  if (!payload?.success) {
    throw new Error('Réponse D1 en échec');
  }
  const first = Array.isArray(payload.result) ? payload.result[0] : null;
  return first?.results ?? [];
}

async function sendMailjetEmail(fetchImpl, env, { subject, text }) {
  const apiKey = env.MAILJET_API_KEY;
  const secretKey = env.MAILJET_SECRET_KEY;
  if (!apiKey || !secretKey) {
    throw new Error('Configuration Mailjet manquante');
  }
  const fromEmail = env.ALERT_FROM_EMAIL || DEFAULT_FROM_EMAIL;
  const toEmail = env.ALERT_TO_EMAIL || DEFAULT_TO_EMAIL;
  const auth = 'Basic ' + Buffer.from(`${apiKey}:${secretKey}`).toString('base64');
  const res = await fetchWithTimeout(
    fetchImpl,
    'https://api.mailjet.com/v3.1/send',
    {
      method: 'POST',
      headers: {
        Authorization: auth,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        Messages: [
          {
            From: { Email: fromEmail, Name: 'OpenBDPM Monitoring' },
            To: [{ Email: toEmail, Name: 'Alertes OpenBDPM' }],
            Subject: subject,
            TextPart: text,
          },
        ],
      }),
    },
    D1_TIMEOUT_MS
  );
  if (!res.ok) {
    throw new Error(`Mailjet HTTP ${res.status}`);
  }
}

export async function runUptimeCheck(opts = {}) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const sleepImpl = opts.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowMs = opts.nowMs ?? Date.now();
  const targetUrl = env.TARGET_URL || DEFAULT_TARGET_URL;

  if (opts.testEmail === true) {
    await sendMailjetEmail(fetchImpl, env, {
      subject: '[TEST] Surveillance OpenBDPM activée',
      text: [
        'Bonjour,',
        '',
        'La surveillance automatique d’OpenBDPM est maintenant active depuis Scaleway Paris (fr-par).',
        '',
        `- Cible vérifiée : ${targetUrl}`,
        '- Fréquence : toutes les 5 minutes',
        '- Alerte envoyée après 2 échecs consécutifs, puis un e-mail de rétablissement dès le retour à la normale.',
        `- Horodatage : ${formatParisTime(nowMs)} (Europe/Paris)`,
        '',
        'Page de statut : https://openbdpm.korch.app/status/',
      ].join('\n'),
    });
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ testEmailSent: true }),
    };
  }

  let probe = await probeStatus(fetchImpl, targetUrl);
  if (!probe.ok) {
    await sleepImpl(RETRY_DELAY_MS);
    probe = await probeStatus(fetchImpl, targetUrl);
  }

  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - RETENTION_DAYS * 86_400_000).toISOString();
  let recordedInD1 = false;
  let alertAction = 'none';

  try {
    const stateRows = await queryD1(
      fetchImpl,
      env,
      'SELECT current_state, consecutive_failures, last_incident_started_at FROM uptime_alert_state WHERE id = 1'
    );
    const prev = stateRows[0] ?? {};
    const prevState = prev.current_state === 'down' ? 'down' : 'ok';
    const prevFailures = Number(prev.consecutive_failures ?? 0);
    const prevIncidentAt = prev.last_incident_started_at ?? null;

    await queryD1(
      fetchImpl,
      env,
      `INSERT INTO uptime_checks (checked_at, ok, http_status, api_state, latency_ms, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [nowIso, probe.ok ? 1 : 0, probe.httpStatus, probe.apiState, probe.latencyMs, probe.errorMessage]
    );
    await queryD1(
      fetchImpl,
      env,
      'DELETE FROM uptime_checks WHERE checked_at < ?',
      [cutoffIso]
    );
    recordedInD1 = true;

    if (probe.ok) {
      if (prevState === 'down') {
        const incidentStartMs = prevIncidentAt ? Date.parse(prevIncidentAt) : NaN;
        const durationTxt = Number.isFinite(incidentStartMs)
          ? formatDuration(nowMs - incidentStartMs)
          : 'inconnue';
        await sendMailjetEmail(fetchImpl, env, {
          subject: '[RÉTABLI] OpenBDPM de nouveau opérationnel',
          text: [
            'OpenBDPM répond de nouveau correctement.',
            '',
            `- Durée estimée de l’incident : ${durationTxt}`,
            `- Latence actuelle : ${probe.latencyMs} ms`,
            `- Version active : ${probe.versionActive ?? 'inconnue'}`,
            `- Horodatage : ${formatParisTime(nowMs)} (Europe/Paris)`,
            '',
            'Page de statut : https://openbdpm.korch.app/status/',
          ].join('\n'),
        });
        alertAction = 'recovery_sent';
        await queryD1(
          fetchImpl,
          env,
          `UPDATE uptime_alert_state
           SET current_state = 'ok', consecutive_failures = 0, last_checked_at = ?, last_alert_sent_at = ?, last_error = NULL
           WHERE id = 1`,
          [nowIso, nowIso]
        );
      } else {
        await queryD1(
          fetchImpl,
          env,
          `UPDATE uptime_alert_state
           SET current_state = 'ok', consecutive_failures = 0, last_checked_at = ?, last_error = NULL
           WHERE id = 1`,
          [nowIso]
        );
      }
    } else {
      const nextFailures = prevFailures + 1;
      if (prevState !== 'down' && nextFailures >= 2) {
        await sendMailjetEmail(fetchImpl, env, {
          subject: '[ALERTE] OpenBDPM indisponible ou dégradé',
          text: [
            'La surveillance OpenBDPM a détecté au moins 2 échecs consécutifs.',
            '',
            `- Statut HTTP : ${probe.httpStatus ?? 'aucune réponse'}`,
            `- État API : ${probe.apiState ?? 'inconnu'}`,
            `- Détail : ${probe.errorMessage ?? 'échec inconnu'}`,
            `- Latence : ${probe.latencyMs} ms`,
            `- Horodatage : ${formatParisTime(nowMs)} (Europe/Paris)`,
            '',
            'Page de statut : https://openbdpm.korch.app/status/',
          ].join('\n'),
        });
        alertAction = 'down_alert_sent';
        await queryD1(
          fetchImpl,
          env,
          `UPDATE uptime_alert_state
           SET current_state = 'down', consecutive_failures = ?, last_checked_at = ?, last_alert_sent_at = ?, last_incident_started_at = ?, last_error = ?
           WHERE id = 1`,
          [nextFailures, nowIso, nowIso, nowIso, probe.errorMessage]
        );
      } else {
        await queryD1(
          fetchImpl,
          env,
          `UPDATE uptime_alert_state
           SET current_state = ?, consecutive_failures = ?, last_checked_at = ?, last_error = ?
           WHERE id = 1`,
          [prevState, nextFailures, nowIso, probe.errorMessage]
        );
      }
    }
  } catch (d1Err) {
    const d1Msg = d1Err instanceof Error ? d1Err.message : String(d1Err);
    if (!probe.ok && (lastFallbackAlertAtMs === 0 || nowMs - lastFallbackAlertAtMs >= FALLBACK_COOLDOWN_MS)) {
      await sendMailjetEmail(fetchImpl, env, {
        subject: '[ALERTE] OpenBDPM et base D1 injoignables',
        text: [
          'OpenBDPM ne répond pas correctement ET la base Cloudflare D1 est également injoignable.',
          '',
          `- Statut HTTP : ${probe.httpStatus ?? 'aucune réponse'}`,
          `- État API : ${probe.apiState ?? 'inconnu'}`,
          `- Erreur API : ${probe.errorMessage ?? 'inconnue'}`,
          `- Erreur D1 : ${d1Msg}`,
          `- Latence : ${probe.latencyMs} ms`,
          `- Horodatage : ${formatParisTime(nowMs)} (Europe/Paris)`,
          '',
          'Page de statut : https://openbdpm.korch.app/status/',
        ].join('\n'),
      });
      lastFallbackAlertAtMs = nowMs;
      alertAction = 'fallback_down_alert_sent';
    }
  }

  return {
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ok: probe.ok,
      httpStatus: probe.httpStatus,
      apiState: probe.apiState,
      latencyMs: probe.latencyMs,
      recordedInD1,
      alertAction,
    }),
  };
}

function parseTestEmailFlag(event) {
  if (!event || event.body === undefined || event.body === null || event.body === '') return false;
  try {
    const raw =
      event.isBase64Encoded && typeof event.body === 'string'
        ? Buffer.from(event.body, 'base64').toString('utf8')
        : event.body;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed?.testEmail === true;
  } catch {
    return false;
  }
}

export async function handle(event) {
  return runUptimeCheck({ testEmail: parseTestEmailFlag(event) });
}
