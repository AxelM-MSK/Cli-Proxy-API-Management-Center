/**
 * Access gate history (tools/ai-gateway/usage-history.mjs): quota readings per account over time,
 * and the account that served each request, drained from the gateway's usage queue.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  accountIdFor,
  accountOf,
  authIndexMap,
  createAccountMatcher,
  keyHash,
  ledgerLine,
  quotaHistoryLine,
  quotaWindows,
  readQuotaHistory,
  summarizeAccounts,
} from '../tools/ai-gateway/usage-history.mjs';

const maskKey = (k: string) => (k ? `${k.slice(0, 8)}…${k.slice(-4)}` : 'none');

describe('quota history lines', () => {
  test('claude windows keep numeric utilization only', () => {
    const w = quotaWindows('claude', {
      five_hour: { utilization: 12.5, resets_at: '2026-12-10T01:00:00Z' },
      seven_day: { utilization: 34, resets_at: '2026-12-12T17:59:00Z' },
      seven_day_opus: { utilization: null, resets_at: null },
    });
    expect(w).toEqual({
      five_hour: { pct: 12.5, resetsAt: '2026-12-10T01:00:00Z' },
      seven_day: { pct: 34, resetsAt: '2026-12-12T17:59:00Z' },
    });
  });

  test('codex windows come from rate_limit', () => {
    const w = quotaWindows('codex', {
      rate_limit: {
        primary_window: { used_percent: '40', limit_window_seconds: 18000, reset_at: 1_800_000_000 },
        secondary_window: { used_percent: 7, limit_window_seconds: 604800 },
      },
    });
    expect(w.primary).toEqual({ pct: 40, resetsAt: new Date(1_800_000_000_000).toISOString(), windowHours: 5 });
    expect(w.secondary).toEqual({ pct: 7, resetsAt: null, windowHours: 168 });
  });

  test('lines mask the email and record refusals', () => {
    const ok = quotaHistoryLine({ ts: 't', provider: 'claude', email: 'it@example.com', usage: { five_hour: { utilization: 1 } } });
    expect(ok).toMatchObject({ provider: 'claude', account: 'it***@example.com', ok: true, accountId: accountIdFor('claude', 'it@example.com') });
    expect(JSON.stringify(ok)).not.toContain('it@example.com');
    const bad = quotaHistoryLine({ ts: 't', provider: 'claude', email: 'it@example.com', error: 'rate limited by provider' });
    expect(bad).toMatchObject({ ok: false, error: 'rate limited by provider' });
    expect(bad).not.toHaveProperty('windows');
  });

  test('readQuotaHistory groups readings per account across days', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qh-'));
    const now = Date.parse('2026-12-09T12:00:00Z');
    const a = (ts: string, extra: object) => JSON.stringify({ ts, provider: 'claude', accountId: 'A', account: 'it***@x', ...extra });
    writeFileSync(join(dir, '2026-12-08.jsonl'), `${a('2026-12-08T10:00:00Z', { ok: true, windows: { seven_day: { pct: 30 } } })}\nnot json\n`);
    writeFileSync(join(dir, '2026-12-09.jsonl'), `${a('2026-12-09T10:00:00Z', { ok: false, error: 'upstream 401' })}\n`);
    writeFileSync(join(dir, '2026-11-01.jsonl'), `${a('2026-11-01T10:00:00Z', { ok: true, windows: {} })}\n`);
    const h = readQuotaHistory(dir, 7, now);
    expect(h.accounts).toHaveLength(1);
    expect(h.accounts[0].points).toEqual([
      { ts: '2026-12-08T10:00:00Z', windows: { seven_day: { pct: 30 } } },
      { ts: '2026-12-09T10:00:00Z', error: 'upstream 401' },
    ]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('account ledger', () => {
  const auths = authIndexMap([
    { auth_index: 'idx-it', type: 'claude', email: 'it@example.com' },
    { auth_index: 'idx-key', type: 'openai-compat', label: 'Foundry' },
  ]);
  const record = (over: object = {}) => ({
    timestamp: '2026-12-09T12:00:00.000Z',
    latency_ms: 2000,
    source: 'it@example.com',
    auth_index: 'idx-it',
    provider: 'claude',
    model: 'claude-x',
    alias: 'claude-x',
    auth_type: 'oauth',
    api_key: 'sk-client-secret-1234',
    failed: false,
    tokens: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 3, cache_creation_tokens: 2, reasoning_tokens: 1 },
    ...over,
  });

  test('a ledger line names the account but never the key or email', () => {
    const l = ledgerLine(record(), { auths, maskKey });
    expect(l).toMatchObject({ account: 'it***@example.com', provider: 'claude', key: 'sk-clien…1234', inputTokens: 10, cachedInputTokens: 3, cacheWriteTokens: 2 });
    const text = JSON.stringify(l);
    expect(text).not.toContain('sk-client-secret-1234');
    expect(text).not.toContain('it@example.com');
  });

  test('non-OAuth accounts use the auth label; an unknown raw source is not copied', () => {
    expect(accountOf({ auth_index: 'idx-key', source: 'sk-upstream-raw' }, auths).account).toBe('Foundry');
    const unknown = accountOf({ auth_index: 'zzz', provider: 'gemini', source: 'AIzaSecret' }, auths);
    expect(unknown.account).toBe('auth:zzz');
    expect(JSON.stringify(unknown)).not.toContain('AIzaSecret');
  });

  test('summarizeAccounts totals per account', () => {
    const lines = [ledgerLine(record(), { auths, maskKey }), ledgerLine(record({ failed: true, tokens: {} }), { auths, maskKey })];
    const s = summarizeAccounts(lines);
    expect(s['it***@example.com']).toMatchObject({ requests: 2, failed: 1, inputTokens: 10, outputTokens: 5, models: { 'claude-x': 2 } });
  });
});

describe('account matcher', () => {
  const start = Date.parse('2026-12-09T12:00:00.000Z');
  const q = (over: object = {}) => ({
    timestamp: new Date(start).toISOString(), latency_ms: 1000, api_key: 'k1', auth_index: 'a1', provider: 'claude',
    source: 'one@example.com', alias: 'claude-x', ...over,
  });

  test('request first, record later', () => {
    const m = createAccountMatcher({ holdMs: 60_000 });
    const got: unknown[] = [];
    m.add({ keyHash: keyHash('k1'), startMs: start + 20, endMs: start + 1020, model: 'claude-x', write: (a) => got.push(a) });
    expect(got).toHaveLength(0);
    expect(m.offer([q()], new Map())).toBe(1);
    expect(got[0]).toMatchObject({ account: 'on***@example.com' });
    expect(m.size).toBe(0);
  });

  test('record first, request later', () => {
    const m = createAccountMatcher({ holdMs: 60_000 });
    const got: unknown[] = [];
    m.offer([q()], new Map());
    expect(m.waitingRecords).toBe(1);
    m.add({ keyHash: keyHash('k1'), startMs: start, endMs: start + 1000, model: 'claude-x', write: (a) => got.push(a) });
    expect(got[0]).toMatchObject({ account: 'on***@example.com' });
    expect(m.waitingRecords).toBe(0);
  });

  test('a different key never matches; parallel requests pair by timing', () => {
    const m = createAccountMatcher({ holdMs: 60_000 });
    const got: Record<string, unknown> = {};
    m.add({ keyHash: keyHash('k1'), startMs: start, endMs: start + 1000, model: 'claude-x', write: (a) => (got.short = a) });
    m.add({ keyHash: keyHash('k1'), startMs: start + 5, endMs: start + 9000, model: 'claude-x', write: (a) => (got.long = a) });
    m.offer([
      q({ api_key: 'other', source: 'x@example.com' }),
      q({ timestamp: new Date(start + 5).toISOString(), latency_ms: 8995, source: 'two@example.com' }),
      q({ source: 'one@example.com' }),
    ], new Map());
    expect(got.short).toMatchObject({ account: 'on***@example.com' });
    expect(got.long).toMatchObject({ account: 'tw***@example.com' });
    expect(m.waitingRecords).toBe(1);
  });

  test('a retried request takes the successful attempt', () => {
    const m = createAccountMatcher({ holdMs: 60_000 });
    let got: unknown;
    m.offer([q({ failed: true, source: 'tired@example.com', latency_ms: 100 }), q({ source: 'fresh@example.com' })], new Map());
    m.add({ keyHash: keyHash('k1'), startMs: start, endMs: start + 1000, model: 'claude-x', write: (a) => (got = a) });
    expect(got).toMatchObject({ account: 'fr***@example.com' });
  });

  test('unmatched requests are written without an account after the hold, or on flush', async () => {
    const m = createAccountMatcher({ holdMs: 30 });
    const got: unknown[] = [];
    m.add({ keyHash: keyHash('k9'), startMs: start, endMs: start, model: 'm', write: (a) => got.push(a) });
    await new Promise((r) => setTimeout(r, 60));
    expect(got).toEqual([null]);
    m.add({ keyHash: keyHash('k9'), startMs: start, endMs: start, model: 'm', write: (a) => got.push(a) });
    m.flush();
    expect(got).toEqual([null, null]);
  });
});

/* ---------------------------------------------------------------- the gate itself */

const listen = (s: Server) =>
  new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)));

describe('access gate with history on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-history-'));
  const CLIENT_KEY = 'sk-history-client-key-9999';
  let queue: object[] = [];
  let statsEnabled = false;
  let statsPuts = 0;
  let child: ChildProcess;
  let upstream: Server;
  let gatePort = 0;

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      let text = '';
      req.on('data', (d) => (text += d));
      req.on('end', () => {
        const path = req.url ?? '/';
        const json = (v: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
        if (path === '/v1/models') return res.writeHead(req.headers.authorization === `Bearer ${CLIENT_KEY}` ? 200 : 401).end('{}');
        if (path === '/v0/management/auth-files') {
          return json({ files: [{ auth_index: 'idx-it', type: 'claude', email: 'it@example.com' }] });
        }
        if (path === '/v0/management/usage-statistics-enabled') {
          if (req.method === 'PUT') { statsPuts++; statsEnabled = JSON.parse(text).value === true; }
          return json({ 'usage-statistics-enabled': statsEnabled });
        }
        if (path.startsWith('/v0/management/usage-queue')) { const out = queue; queue = []; return json(out); }
        if (path === '/v0/management/api-call') {
          return json({ status_code: 200, body: JSON.stringify({ seven_day: { utilization: 34, resets_at: '2026-12-12T17:59:00Z' } }) });
        }
        if (path === '/v1/messages') {
          const started = new Date().toISOString();
          setTimeout(() => {
            // Like CLIProxyAPI v8: compressed whenever the caller accepts it.
            const reply = JSON.stringify({ usage: { input_tokens: 7, output_tokens: 3 } });
            const gzip = /gzip/.test(String(req.headers['accept-encoding'] ?? ''));
            res.writeHead(200, { 'content-type': 'application/json', ...(gzip ? { 'content-encoding': 'gzip' } : {}) });
            res.end(gzip ? gzipSync(reply) : reply);
            // The gateway publishes its usage record right after the response.
            queue.push({
              timestamp: started, latency_ms: 50, source: 'it@example.com', auth_index: 'idx-it', provider: 'claude',
              model: 'claude-x', alias: 'claude-x', auth_type: 'oauth', api_key: req.headers.authorization?.slice(7),
              failed: false, tokens: { input_tokens: 7, output_tokens: 3 },
            });
          }, 50);
          return;
        }
        res.writeHead(404).end('{}');
      });
    });
    const upPort = await listen(upstream);
    const probe = createServer();
    gatePort = await listen(probe);
    await new Promise((r) => probe.close(r));
    writeFileSync(join(dir, 'mgmt.key'), 'test-management-key');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      port: gatePort,
      upstreamPorts: { gateway: upPort },
      teamDomain: 'https://team.example.com',
      aud: 'console-aud',
      allowedEmails: ['user@example.com'],
      managementKeyFile: join(dir, 'mgmt.key'),
      quotaStateFile: join(dir, 'quota.json'),
      entra: { tenantId: 't', audience: 'a', scope: 's', allowedUsers: [], userKeysFile: join(dir, 'user-keys.json'), usageDir: join(dir, 'usage') },
      history: { quotaDir: join(dir, 'quota-history'), accountDir: join(dir, 'accounts'), drainIntervalMs: 200 },
    }));
    child = spawn('node', [join(import.meta.dir, '../tools/ai-gateway/access-gate.mjs')], {
      env: { ...process.env, GATE_CONFIG: join(dir, 'config.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('gate did not start')), 10_000);
      child.stdout?.on('data', (d) => String(d).includes('listening') && (clearTimeout(t), resolve()));
      child.on('exit', (c) => reject(new Error(`gate exited ${c}`)));
    });
  });

  afterAll(() => {
    child?.kill();
    upstream?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const lines = (sub: string) => {
    const d = join(dir, sub);
    if (!existsSync(d)) return [];
    return readdirSync(d).flatMap((f) => readFileSync(join(d, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  };

  test('turns usage statistics on and names the serving account on the usage line', async () => {
    const r = await fetch(`http://127.0.0.1:${gatePort}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CLIENT_KEY}`,
        'content-type': 'application/json',
        // What Claude Code sends; the gate must still be able to read the token counts.
        'accept-encoding': 'gzip, deflate, br, zstd',
      },
      body: JSON.stringify({ model: 'claude-x' }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ usage: { input_tokens: 7, output_tokens: 3 } });
    for (let i = 0; i < 50 && lines('usage').length === 0; i++) await new Promise((res) => setTimeout(res, 100));
    const [usage] = lines('usage');
    expect(usage).toMatchObject({ model: 'claude-x', inputTokens: 7, outputTokens: 3, account: 'it***@example.com', accountId: accountIdFor('claude', 'it@example.com') });
    const [ledger] = lines('accounts');
    expect(ledger).toMatchObject({ account: 'it***@example.com', inputTokens: 7, outputTokens: 3 });
    expect(JSON.stringify(ledger)).not.toContain(CLIENT_KEY);
    expect(statsEnabled).toBe(true);
    expect(statsPuts).toBe(1);
  });

  test('records a quota reading per account when quota is asked', async () => {
    const r = await fetch(`http://127.0.0.1:${gatePort}/v1/_msk/quota`, { headers: { authorization: `Bearer ${CLIENT_KEY}` } });
    expect(r.status).toBe(200);
    const [h] = lines('quota-history');
    expect(h).toMatchObject({ provider: 'claude', account: 'it***@example.com', ok: true, windows: { seven_day: { pct: 34 } } });
  });

  test('quota history needs the console sign-in', async () => {
    const r = await fetch(`http://127.0.0.1:${gatePort}/_bridge/quota-history?days=7`);
    expect(r.status).toBe(401);
  });
});
