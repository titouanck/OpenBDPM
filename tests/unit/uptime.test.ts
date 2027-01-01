import { beforeEach, describe, expect, it } from 'vitest';
import {
  resetFallbackAlertCooldownForTests,
  runUptimeCheck,
} from '../../deploy/scaleway/uptime/handler.js';

const BASE_ENV = {
  TARGET_URL: 'https://openbdpm.korch.app/v1/status',
  CLOUDFLARE_ACCOUNT_ID: 'acc-test',
  CLOUDFLARE_D1_DATABASE_ID: 'db-test',
  CLOUDFLARE_D1_API_TOKEN: 'd1-tok',
  MAILJET_API_KEY: 'mj-key',
  MAILJET_SECRET_KEY: 'mj-sec',
  ALERT_FROM_EMAIL: 'noreply@korch.app',
  ALERT_TO_EMAIL: 'alerts@korch.app',
};

interface MockState {
  current_state: 'ok' | 'down';
  consecutive_failures: number;
  last_incident_started_at: string | null;
}

function makeHarness(opts: {
  probeResponder: () => Response | Promise<Response>;
  d1Available?: boolean;
  initialState?: Partial<MockState>;
}) {
  const state: MockState = {
    current_state: 'ok',
    consecutive_failures: 0,
    last_incident_started_at: null,
    ...opts.initialState,
  };
  const checks: Array<{ ok: number; httpStatus: number | null; apiState: string | null }> = [];
  const emails: Array<{ subject: string; text: string; to: string; from: string }> = [];
  let d1Calls = 0;

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === BASE_ENV.TARGET_URL) {
      return opts.probeResponder();
    }
    if (url.includes('/d1/database/')) {
      d1Calls++;
      if (opts.d1Available === false) {
        return new Response('D1 down', { status: 503 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { sql: string; params?: unknown[] };
      if (body.sql.startsWith('SELECT current_state')) {
        return new Response(
          JSON.stringify({ success: true, result: [{ results: [state] }] }),
          { status: 200 }
        );
      }
      if (body.sql.startsWith('INSERT INTO uptime_checks')) {
        const p = body.params ?? [];
        checks.push({
          ok: Number(p[1]),
          httpStatus: (p[2] as number | null) ?? null,
          apiState: (p[3] as string | null) ?? null,
        });
      } else if (body.sql.startsWith('UPDATE uptime_alert_state')) {
        const p = body.params ?? [];
        if (body.sql.includes("SET current_state = 'ok'")) {
          state.current_state = 'ok';
          state.consecutive_failures = 0;
        } else if (body.sql.includes("SET current_state = 'down'")) {
          state.current_state = 'down';
          state.consecutive_failures = Number(p[0]);
          state.last_incident_started_at = String(p[3]);
        } else {
          state.current_state = p[0] === 'down' ? 'down' : 'ok';
          state.consecutive_failures = Number(p[1]);
        }
      }
      return new Response(JSON.stringify({ success: true, result: [{ results: [] }] }), { status: 200 });
    }
    if (url === 'https://api.mailjet.com/v3.1/send') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        Messages: Array<{
          Subject: string;
          TextPart: string;
          To: Array<{ Email: string }>;
          From: { Email: string };
        }>;
      };
      const m = payload.Messages[0]!;
      emails.push({
        subject: m.Subject,
        text: m.TextPart,
        to: m.To[0]!.Email,
        from: m.From.Email,
      });
      return new Response(JSON.stringify({ Messages: [{ Status: 'success' }] }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  return { state, checks, emails, getD1Calls: () => d1Calls, fetchImpl };
}

describe('Scaleway uptime check handler', () => {
  beforeEach(() => {
    resetFallbackAlertCooldownForTests();
  });

  it('records ok check without sending email', async () => {
    const h = makeHarness({
      probeResponder: () =>
        new Response(JSON.stringify({ data: { etat: 'ok', versionActive: 4 } }), { status: 200 }),
    });
    const res = await runUptimeCheck({
      env: BASE_ENV,
      fetchImpl: h.fetchImpl as typeof fetch,
      sleepImpl: async () => {},
      nowMs: Date.parse('2027-01-01T18:00:00.000Z'),
    });
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body).toMatchObject({ ok: true, httpStatus: 200, apiState: 'ok', recordedInD1: true, alertAction: 'none' });
    expect(h.checks).toEqual([{ ok: 1, httpStatus: 200, apiState: 'ok' }]);
    expect(h.emails).toHaveLength(0);
  });

  it('waits for 2 consecutive failures before alerting, avoids duplicate down alerts, and sends recovery email', async () => {
    let failing = true;
    let probeCalls = 0;
    const h = makeHarness({
      probeResponder: () => {
        probeCalls++;
        if (failing) {
          return new Response(JSON.stringify({ data: { etat: 'degrade' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { etat: 'ok', versionActive: 4 } }), { status: 200 });
      },
    });
    const noopSleep = async () => {};
    const t0 = Date.parse('2027-01-01T18:00:00.000Z');

    // 1er échec (avec 1 retry immédiat => 2 appels HTTP) -> pas d'e-mail
    const r1 = JSON.parse((await runUptimeCheck({ env: BASE_ENV, fetchImpl: h.fetchImpl as typeof fetch, sleepImpl: noopSleep, nowMs: t0 })).body);
    expect(probeCalls).toBe(2);
    expect(r1).toMatchObject({ ok: false, alertAction: 'none' });
    expect(h.state.consecutive_failures).toBe(1);
    expect(h.emails).toHaveLength(0);

    // 2e échec consécutif -> passe down + 1 e-mail [ALERTE]
    const r2 = JSON.parse((await runUptimeCheck({ env: BASE_ENV, fetchImpl: h.fetchImpl as typeof fetch, sleepImpl: noopSleep, nowMs: t0 + 300_000 })).body);
    expect(r2).toMatchObject({ ok: false, alertAction: 'down_alert_sent' });
    expect(h.state.current_state).toBe('down');
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0]!.subject).toContain('[ALERTE]');
    expect(h.emails[0]!.to).toBe('alerts@korch.app');
    expect(h.emails[0]!.from).toBe('noreply@korch.app');

    // 3e échec consécutif -> aucun doublon
    const r3 = JSON.parse((await runUptimeCheck({ env: BASE_ENV, fetchImpl: h.fetchImpl as typeof fetch, sleepImpl: noopSleep, nowMs: t0 + 600_000 })).body);
    expect(r3).toMatchObject({ ok: false, alertAction: 'none' });
    expect(h.emails).toHaveLength(1);

    // Retour à OK -> passe ok + 1 e-mail [RÉTABLI]
    failing = false;
    const r4 = JSON.parse((await runUptimeCheck({ env: BASE_ENV, fetchImpl: h.fetchImpl as typeof fetch, sleepImpl: noopSleep, nowMs: t0 + 900_000 })).body);
    expect(r4).toMatchObject({ ok: true, alertAction: 'recovery_sent' });
    expect(h.state.current_state).toBe('ok');
    expect(h.state.consecutive_failures).toBe(0);
    expect(h.emails).toHaveLength(2);
    expect(h.emails[1]!.subject).toContain('[RÉTABLI]');
    expect(h.emails[1]!.text).toContain('10 min');
  });

  it('sends fallback alert with cooldown when both API and D1 are unreachable', async () => {
    const h = makeHarness({
      probeResponder: () => new Response('down', { status: 502 }),
      d1Available: false,
    });
    const t0 = Date.parse('2027-01-01T18:00:00.000Z');
    const r1 = JSON.parse((await runUptimeCheck({ env: BASE_ENV, fetchImpl: h.fetchImpl as typeof fetch, sleepImpl: async () => {}, nowMs: t0 })).body);
    expect(r1).toMatchObject({ ok: false, recordedInD1: false, alertAction: 'fallback_down_alert_sent' });
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0]!.subject).toContain('base D1 injoignables');

    // Appel immédiat pendant le cooldown -> pas de doublon
    const r2 = JSON.parse((await runUptimeCheck({ env: BASE_ENV, fetchImpl: h.fetchImpl as typeof fetch, sleepImpl: async () => {}, nowMs: t0 + 60_000 })).body);
    expect(r2).toMatchObject({ ok: false, recordedInD1: false, alertAction: 'none' });
    expect(h.emails).toHaveLength(1);
  });

  it('sends test email without touching D1 when testEmail is true', async () => {
    const h = makeHarness({
      probeResponder: () => new Response('should not run', { status: 500 }),
    });
    const res = await runUptimeCheck({
      env: BASE_ENV,
      fetchImpl: h.fetchImpl as typeof fetch,
      sleepImpl: async () => {},
      testEmail: true,
      nowMs: Date.parse('2027-01-01T18:00:00.000Z'),
    });
    expect(JSON.parse(res.body)).toEqual({ testEmailSent: true });
    expect(h.getD1Calls()).toBe(0);
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0]!.subject).toContain('[TEST]');
  });
});
