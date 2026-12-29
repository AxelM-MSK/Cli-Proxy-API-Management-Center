// access-gate: the gateway's front door behind cloudflared.
//
// Microsoft sign-in (Cloudflare Access) is the console login. Access forwards a
// signed JWT in `Cf-Access-Jwt-Assertion`; this gate verifies it (RS256 against
// the team's published keys, audience = the console app, allowed emails) and,
// for management and Foundry-usage calls, swaps in the real management key so
// the browser never sees or needs it.
//
//   /v1/_msk/quota                -> answered here (gateway API key or Entra token; Ledger quota)
//   /v1/_msk/usage                -> answered here (Entra token of a gateway admin; usage per person and key)
//   /_bridge/usage                -> answered here (signed-in console users; usage per person, key and account)
//   /_bridge/quota-history        -> answered here (signed-in console users; past quota readings per account)
//   /v1/* with an Entra token     -> token verified, swapped for that person's own key (CONFIG.entra);
//                                    held to their app's model account (CONFIG.appAccounts); an app
//                                    with its own gateway instance gets its models there (upstream)
//   /v1/*                         -> 8317 untouched (per-user API keys; Access bypassed)
//   /_bridge/auth/whoami          -> answered here (signed-in email, for auto-login)
//   /_bridge/cursor/*             -> 8319 (signed-in only; bridge key auth as before)
//   /_bridge/foundry/*            -> 8320 (signed-in only; management key injected)
//   /v8|v0/management/*           -> 8317 (signed-in only; management key injected)
//   everything else               -> 8317 (signed-in only)
//
// Defense in depth: Cloudflare Access already blocks unsigned requests at the
// edge; the gate re-checks so a misconfigured Access app cannot expose the console.

import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { bodyModel, loadAppAccounts, planRequest, upstreamApp, upstreamFor } from './app-accounts.mjs';
import { appSubjectAccess, loadAppSubjects } from './app-subjects.mjs';
import { mergeExtraQuota } from './quota-extra.mjs';
import {
  appendDaily, authIndexMap, createAccountMatcher, keyHash, ledgerLine, quotaHistoryLine, readDays,
  readQuotaHistory, summarizeAccounts,
} from './usage-history.mjs';

const CONFIG = JSON.parse(readFileSync(process.env.GATE_CONFIG ?? '/opt/cliproxy/access-gate/config.json', 'utf8'));
const HOST = '127.0.0.1';
const PORT = CONFIG.port ?? 8316;
const TEAM = CONFIG.teamDomain; // e.g. https://msk-mso.cloudflareaccess.com
const AUD = CONFIG.aud;
const ALLOWED = new Set((CONFIG.allowedEmails ?? []).map((e) => e.toLowerCase()));
const MGMT_KEY = readFileSync(CONFIG.managementKeyFile, 'utf8').trim();
const UPSTREAM = { gateway: 8317, cursor: 8319, foundry: 8320, ...(CONFIG.upstreamPorts ?? {}) };

if (!TEAM || !AUD || ALLOWED.size === 0 || !MGMT_KEY) throw new Error('access-gate config incomplete');

/* --------------------------------------------------------- JWT verify */

let jwks = { at: 0, keys: new Map() };

async function signingKey(kid) {
  if (!jwks.keys.has(kid) || Date.now() - jwks.at > 60 * 60 * 1000) {
    const res = await fetch(`${TEAM}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) });
    const body = await res.json();
    jwks = { at: Date.now(), keys: new Map((body.keys ?? []).map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })])) };
  }
  return jwks.keys.get(kid) ?? null;
}

const b64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** Returns the signed-in email, or null. */
async function accessUser(req) {
  const token = req.headers['cf-access-jwt-assertion'];
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(b64url(parts[0]).toString('utf8'));
    const claims = JSON.parse(b64url(parts[1]).toString('utf8'));
    if (header.alg !== 'RS256') return null;
    const key = await signingKey(header.kid);
    if (!key) return null;
    const ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64url(parts[2]));
    if (!ok) return null;
    const now = Math.floor(Date.now() / 1000);
    const audOk = Array.isArray(claims.aud) ? claims.aud.includes(AUD) : claims.aud === AUD;
    if (!audOk || claims.iss !== TEAM || !(claims.exp > now) || (claims.nbf && claims.nbf > now + 60)) return null;
    const email = String(claims.email ?? '').toLowerCase();
    return ALLOWED.has(email) ? email : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------- Entra sign-in for /v1 (keyless clients) */

// API clients (the msk agent) may send a Microsoft Entra access token instead of a gateway API key.
// The gate verifies it (RS256 against the tenant's keys, issuer, audience, scope, expiry, allowlist)
// and swaps in that person's own gateway API key, created on first use and named after them, so
// usage is tracked per person while nobody holds a key. Off unless CONFIG.entra is set.
const ENTRA = CONFIG.entra ?? null; // { tenantId, audience, scope, allowedUsers: ["*"|upn...], userKeysFile, gatewayConfig }
// Which model account each app may reach (app-accounts.mjs). No block = off.
const APP_ACCOUNTS = loadAppAccounts(CONFIG.appAccounts);
const APP_SUBJECTS = loadAppSubjects(CONFIG.appSubjects, APP_ACCOUNTS);
let entraJwks = { at: 0, keys: new Map() };

async function entraSigningKey(kid) {
  if (!entraJwks.keys.has(kid) || Date.now() - entraJwks.at > 60 * 60 * 1000) {
    const url = ENTRA.jwksUri ?? `https://login.microsoftonline.com/${ENTRA.tenantId}/discovery/v2.0/keys`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const body = await res.json();
    entraJwks = { at: Date.now(), keys: new Map((body.keys ?? []).map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })])) };
  }
  return entraJwks.keys.get(kid) ?? null;
}

const looksLikeJwt = (auth) => /^Bearer eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(auth ?? '');

/** Returns { oid, upn, name, roles } for a valid, allowed Entra token, or null. */
async function entraUser(auth) {
  if (!ENTRA || !looksLikeJwt(auth)) return null;
  const parts = auth.slice(7).split('.');
  try {
    const header = JSON.parse(b64url(parts[0]).toString('utf8'));
    const c = JSON.parse(b64url(parts[1]).toString('utf8'));
    if (header.alg !== 'RS256') return null;
    const key = await entraSigningKey(header.kid);
    if (!key || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64url(parts[2]))) return null;
    const now = Math.floor(Date.now() / 1000);
    if (c.iss !== `https://login.microsoftonline.com/${ENTRA.tenantId}/v2.0` || c.tid !== ENTRA.tenantId) return null;
    if (c.aud !== ENTRA.audience || !(c.exp > now) || (c.nbf && c.nbf > now + 60)) return null;
    if (!String(c.scp ?? '').split(' ').includes(ENTRA.scope)) return null;
    const upn = String(c.preferred_username ?? c.upn ?? '').toLowerCase();
    const allowed = ENTRA.allowedUsers ?? [];
    if (!c.oid || !upn || !(allowed.includes('*') || allowed.map((u) => u.toLowerCase()).includes(upn))) return null;
    return { oid: c.oid, upn, name: c.name ?? upn, roles: Array.isArray(c.roles) ? c.roles.map(String) : [] };
  } catch {
    return null;
  }
}

let keyLock = Promise.resolve();
/** The person's own gateway API key; created (and added to the gateway config) on first use. */
function userKey(user) {
  const run = keyLock.then(async () => {
    let map = {};
    try { map = JSON.parse(readFileSync(ENTRA.userKeysFile, 'utf8')); } catch {}
    if (map[user.oid]?.key) return map[user.oid].key;
    const slug = user.upn.split('@')[0].replace(/[^a-z0-9]/g, '').slice(0, 24) || 'user';
    const key = `sk-msk-u-${slug}-${randomBytes(18).toString('base64url')}`;
    await addGatewayKey(key);
    map[user.oid] = { upn: user.upn, name: user.name, key, created: new Date().toISOString() };
    writeFileSync(ENTRA.userKeysFile, JSON.stringify(map, null, 1), { mode: 0o600 });
    console.log(`entra: created gateway key for ${user.upn}`);
    // the gateway hot-reloads its config; wait until it accepts the new key
    for (let i = 0; i < 20; i++) {
      if ((await local('GET', '/v1/models', `Bearer ${key}`).catch(() => ({ status: 0 }))).status === 200) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    return key;
  });
  keyLock = run.catch(() => {});
  return run;
}

/**
 * For /v1 requests: swap a valid Entra token for the person's key. OpenAI-style clients send it as
 * `Authorization: Bearer`, Anthropic-style clients as `x-api-key`. Returns false if a token was
 * sent but rejected; API-key clients pass through untouched.
 */
async function applyEntra(req) {
  const fromXKey = looksLikeJwt(`Bearer ${req.headers['x-api-key'] ?? ''}`);
  const auth = fromXKey ? `Bearer ${req.headers['x-api-key']}` : req.headers.authorization;
  if (!looksLikeJwt(auth)) return true;
  const user = await entraUser(auth);
  if (!user) return false;
  // Membership is independent of the model-routing mode and precedes key creation/upstream I/O.
  if (!appSubjectAccess(APP_SUBJECTS, {
    roles: user.roles, objectId: user.oid, headerValue: req.headers[APP_ACCOUNTS.header],
  })) return false;
  const key = await userKey(user);
  if (fromXKey) req.headers['x-api-key'] = key;
  else req.headers.authorization = `Bearer ${key}`;
  req.mskCredHeader = fromXKey ? 'x-api-key' : 'authorization';
  req.mskUser = user.upn;
  req.mskRoles = user.roles;
  return true;
}

/* ------------------------------------------------------------ per-person usage */

// One JSONL line per /v1 request: who, model, status, tokens. Tokens are read from the response as
// it streams through (last usage numbers seen), so streaming and non-streaming both work.
const USAGE_DIR = ENTRA?.usageDir ?? '/opt/cliproxy/access-gate/usage';
const KEY_LABELS = new Map(Object.entries(CONFIG.keyLabels ?? {})); // optional: { "<api key>": "label" }

const GATEWAY_CONFIG = ENTRA?.gatewayConfig ?? CONFIG.gatewayConfig ?? '/opt/cliproxy/config.yaml';

// History beyond the usage lines (usage-history.mjs). No `history` block = off.
//   quotaDir:        every quota reading (and refusal) per account, one line each
//   quotaIntervalMs: how often the gate takes readings by itself (default 10 min; per-provider
//                    minimum intervals and 429 backoff still apply)
//   accountDir:      per-account token ledger drained from the gateway's usage queue; also adds
//                    `account` to the usage lines
const HISTORY = CONFIG.history ?? null;
const QUOTA_HISTORY_DIR = HISTORY?.quotaDir ?? null;
const ACCOUNT_DIR = HISTORY?.accountDir ?? null;
const ACCOUNT_MATCHER = ACCOUNT_DIR ? createAccountMatcher({ holdMs: HISTORY.accountHoldMs ?? 20_000 }) : null;

const requestKey = (req) => String(req.headers['x-api-key'] ?? req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

/** Non-secret id for an API key: its prefix (with the owner slug for per-person keys) and last 4. */
export function maskKey(k) {
  if (!k) return 'none';
  const prefix = k.match(/^sk-msk-u-[a-z0-9]+-/)?.[0] ?? k.slice(0, Math.min(8, Math.max(k.length - 4, 0)));
  return `${prefix}…${k.slice(-4)}`;
}

function readUserKeys() {
  try { return JSON.parse(readFileSync(ENTRA?.userKeysFile ?? '', 'utf8')); } catch { return {}; }
}

/**
 * access.api-keys from the gateway config text, in either layout CLIProxyAPI uses: a block list
 * (`api-keys:` then `- "key"` lines) or, after the gateway rewrites its own config (management
 * API saves), a one-line flow list (`api-keys: ["a", "b"]`). [] when neither is found.
 */
export function parseAccessKeys(text) {
  const block = String(text).match(/^access:\r?\n {4}api-keys:\r?\n((?: {8}- "[^"\r\n]+"\r?\n?)+)/m);
  if (block) return [...block[1].matchAll(/- "([^"\r\n]+)"/g)].map((x) => x[1]);
  const flow = String(text).match(/^access:\r?\n {4}api-keys: *(\[[^\r\n]*\])/m);
  if (flow) {
    try {
      const list = JSON.parse(flow[1]);
      return Array.isArray(list) ? list.filter((k) => typeof k === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** The gateway's client API keys (access.api-keys), or [] if the config cannot be read. */
function configuredKeys() {
  try {
    return parseAccessKeys(readFileSync(GATEWAY_CONFIG, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Add a client API key through the gateway's management API (GET then PUT access.api-keys). The
 * gateway saves its config itself and takes the key at once, whatever layout the file is in;
 * editing config.yaml by hand broke when the gateway had rewritten the list on one line.
 */
async function addGatewayKey(key) {
  const mgmt = `Bearer ${MGMT_KEY}`;
  const got = await local('GET', '/v0/management/api-keys', mgmt);
  if (got.status !== 200) throw new Error(`gateway api-keys read failed (${got.status})`);
  const keys = JSON.parse(got.text)['api-keys'];
  if (!Array.isArray(keys) || !keys.length) throw new Error('gateway api-keys read returned no list; not overwriting');
  if (keys.includes(key)) return;
  const put = await local('PUT', '/v0/management/api-keys', mgmt, [...keys, key]);
  if (put.status !== 200) throw new Error(`gateway api-keys save failed (${put.status})`);
}

/** Who a key belongs to: an explicit label, the person it was created for, or nobody known. */
function keyOwner(k, userKeys = readUserKeys()) {
  if (KEY_LABELS.has(k)) return KEY_LABELS.get(k);
  return Object.values(userKeys).find((v) => v.key === k)?.upn ?? null;
}

function callerLabel(req) {
  if (req.mskUser) return req.mskUser;
  const k = requestKey(req);
  if (!k) return 'anonymous';
  return keyOwner(k) ?? `key:${k.slice(0, 10)}`;
}

const lastInt = (text, names) => {
  let v;
  for (const n of names) for (const m of text.matchAll(new RegExp(`"${n}"\\s*:\\s*(\\d+)`, 'g'))) v = Math.max(v ?? 0, Number(m[1]));
  return v;
};

/** Call BEFORE piping the request upstream, so the model name in the body is seen. */
function tapRequest(req) {
  req.mskStarted = Date.now();
  req.mskHead = '';
  req.on('data', (d) => { if (req.mskHead.length < 65536) req.mskHead += d.toString('utf8', 0, Math.min(d.length, 65536)); });
}

function writeUsage(rec) {
  try {
    mkdirSync(USAGE_DIR, { recursive: true });
    appendFileSync(`${USAGE_DIR}/${rec.ts.slice(0, 10)}.jsonl`, `${JSON.stringify(rec)}\n`);
  } catch (e) {
    console.error(`usage log failed: ${e.message}`);
  }
}

function trackUsage(req, up, path) {
  const started = req.mskStarted ?? Date.now();
  const reqHead = () => req.mskHead ?? '';
  let tail = '';
  up.on('data', (d) => { tail = (tail + d.toString('utf8')).slice(-131072); });
  up.on('end', () => {
    const rec = {
      ts: new Date().toISOString(),
      user: callerLabel(req),
      key: maskKey(requestKey(req)),
      path,
      model: reqHead().match(/"model"\s*:\s*"([^"]+)"/)?.[1] ?? null,
      status: up.statusCode,
      inputTokens: lastInt(tail, ['input_tokens', 'prompt_tokens']) ?? null,
      outputTokens: lastInt(tail, ['output_tokens', 'completion_tokens']) ?? null,
      cachedInputTokens: lastInt(tail, ['cache_read_input_tokens', 'cached_tokens']) ?? null,
      cacheWriteTokens: lastInt(tail, ['cache_creation_input_tokens', 'cache_write_tokens']) ?? null,
      ms: Date.now() - started,
      ...appLog(req),
      ...(req.mskUpstream ? { upstream: req.mskUpstream } : {}),
    };
    // Requests served by this gateway wait briefly for its usage record, which names the account.
    // Another gateway instance (req.mskUpstream) keeps its own queue: written as before.
    const kh = keyHash(requestKey(req));
    if (ACCOUNT_MATCHER && !req.mskUpstream && kh) {
      ACCOUNT_MATCHER.add({
        keyHash: kh, startMs: started, endMs: Date.now(), model: rec.model,
        write: (a) => writeUsage({ ...rec, account: a?.account ?? null, accountId: a?.accountId ?? null }),
      });
      scheduleDrain();
    } else {
      writeUsage(rec);
    }
  });
}

/* ------------------------------------------------- app accounts (CONFIG.appAccounts) */

const appCaller = (req) => ({
  entra: Boolean(req.mskUser),
  roles: req.mskRoles ?? [],
  headerValue: req.headers[APP_ACCOUNTS.header],
});

const appPlan = (req, bodyText, websocket = false) => planRequest(APP_ACCOUNTS, { ...appCaller(req), bodyText, websocket });

/** The app-account fields for the usage record: the plan made in enforce mode, else (shadow) now. */
function appLog(req) {
  if (req.mskAppLog) return req.mskAppLog;
  return appPlan(req, req.mskHead ?? '').log;
}

const MAX_ENFORCE_BODY = 64 * 1024 * 1024;

/** Entra caller in enforce mode or of an upstream app: read the whole body to check, rewrite or route by model. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > MAX_ENFORCE_BODY) return req.destroy(new Error('body too large'));
      chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// The client key for an app's own gateway instance (appAccounts upstream), read when needed so a
// rotated file is picked up without a restart. A missing or unusable key is not cached.
const upstreamKeys = new Map(); // keyFile -> { at, key }
let upstreamKeyWarnedAt = 0;

function upstreamKey(file) {
  const hit = upstreamKeys.get(file);
  if (hit && Date.now() - hit.at < 60_000) return hit.key;
  let key = '';
  try { key = readFileSync(file, 'utf8').trim(); } catch {}
  // One header-safe token only: http.request throws on a newline or non-Latin-1 character.
  if (!/^[\x21-\x7e]+$/.test(key)) key = '';
  if (key) upstreamKeys.set(file, { at: Date.now(), key });
  else upstreamKeys.delete(file);
  return key;
}

const emptyTotals = () => ({ requests: 0, errors: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, models: {}, lastUsed: null });

function addRecord(t, r) {
  t.requests++;
  if (!(r.status >= 200 && r.status < 400)) t.errors++;
  t.inputTokens += r.inputTokens ?? 0;
  t.cachedInputTokens += r.cachedInputTokens ?? 0;
  t.cacheWriteTokens += r.cacheWriteTokens ?? 0;
  t.outputTokens += r.outputTokens ?? 0;
  t.models[r.model ?? '?'] = (t.models[r.model ?? '?'] ?? 0) + 1;
  if (r.ts && (!t.lastUsed || r.ts > t.lastUsed)) t.lastUsed = r.ts;
}

/**
 * Totals per person and per API key over the last `days` days (UTC, today included). Keys are
 * reported only by their masked id; configured keys with no traffic are listed with zeros.
 * Records written before keys were logged get their key from the owner, where known.
 */
export function summarizeUsage(days, { dir = USAGE_DIR, now = Date.now(), keys = configuredKeys(), userKeys = readUserKeys(), accountDir = ACCOUNT_DIR } = {}) {
  const users = {};
  const byKey = {};
  const keyEntry = (id, owner) => {
    const k = (byKey[id] ??= { owner: owner ?? null, configured: false, ...emptyTotals() });
    if (!k.owner && owner) k.owner = owner;
    return k;
  };
  const ownerToKey = new Map();
  for (const k of keys) {
    const owner = keyOwner(k, userKeys);
    keyEntry(maskKey(k), owner).configured = true;
    if (owner && !ownerToKey.has(owner)) ownerToKey.set(owner, maskKey(k));
  }
  for (const v of Object.values(userKeys)) if (v?.upn && v.key && !ownerToKey.has(v.upn)) ownerToKey.set(v.upn, maskKey(v.key));

  for (let i = 0; i < days; i++) {
    const day = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
    let lines = [];
    try { lines = readFileSync(`${dir}/${day}.jsonl`, 'utf8').trim().split('\n'); } catch { continue; }
    for (const l of lines) {
      let r; try { r = JSON.parse(l); } catch { continue; }
      const who = r.user ?? 'anonymous';
      // 'none' = the request carried no key (same id maskKey gives an empty key).
      const id = r.key ?? ownerToKey.get(who) ?? (who.startsWith('key:') ? `${who.slice(4)}…` : who === 'anonymous' ? 'none' : 'unknown');
      const u = (users[who] ??= { ...emptyTotals(), keys: [] });
      addRecord(u, r);
      if (!u.keys.includes(id)) u.keys.push(id);
      if (r.account !== undefined) {
        const acct = r.account ?? (r.upstream ? `${r.upstream} gateway` : 'unmatched');
        (u.accounts ??= {})[acct] = (u.accounts[acct] ?? 0) + 1;
      }
      addRecord(keyEntry(id, who.startsWith('key:') ? null : who), r);
    }
  }
  const accounts = accountDir ? summarizeAccounts(readDays(accountDir, days, now)) : undefined;
  return { days, generatedAt: new Date(now).toISOString(), users, keys: byKey, ...(accounts ? { accounts } : {}) };
}

const parseDays = (req) => Math.min(Math.max(Number(new URL(req.url, 'http://x').searchParams.get('days')) || 7, 1), 90);

/** GET /v1/_msk/usage?days=7: totals per person and key. Admins only (CONFIG.entra.admins). */
async function usageReport(req, res) {
  const user = await entraUser(req.headers.authorization);
  if (!user || !(ENTRA.admins ?? []).map((a) => a.toLowerCase()).includes(user.upn)) return deny(res, 403, 'gateway admins only (Microsoft token)');
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(summarizeUsage(parseDays(req))));
}

/** GET /_bridge/usage?days=7: the same report for the console (Cloudflare Access sign-in). */
function consoleUsageReport(req, res) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(summarizeUsage(parseDays(req))));
}

/** GET /_bridge/quota-history?days=7: past quota readings per account (console sign-in). */
function consoleQuotaHistory(req, res) {
  if (!QUOTA_HISTORY_DIR) return deny(res, 404, 'quota history is not enabled');
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(readQuotaHistory(QUOTA_HISTORY_DIR, parseDays(req))));
}

/* ------------------------------------------------------------ routing */

/* ------------------------------------------------- Ledger quota for API-key clients */

// GET /v1/_msk/quota: subscription quota (Claude / Codex usage windows) for clients that hold a
// gateway API key but cannot pass Cloudflare Access, e.g. the msk terminal agent. Read-only;
// the management key is used here on the VM and never returned. Cached for 60 s.
const QUOTA_SOURCES = {
  claude: {
    // Anthropic rate-limits this endpoint hard (429 when polled every minute): ask at most every 5 min.
    minIntervalMs: 5 * 60_000,
    url: 'https://api.anthropic.com/api/oauth/usage',
    header: { 'User-Agent': 'claude-cli/2.1.280 (external, cli)', Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'anthropic-beta': 'oauth-2025-04-20' },
  },
  codex: {
    minIntervalMs: 60_000,
    url: 'https://chatgpt.com/backend-api/wham/usage',
    header: { Authorization: 'Bearer $TOKEN$', 'Content-Type': 'application/json', 'User-Agent': 'codex-tui/0.149.1 (codex-tui; 0.149.1)' },
  },
};

function local(method, path, auth, body) {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: HOST, port: UPSTREAM.gateway, method, path, headers: { authorization: auth, 'content-type': 'application/json' } }, (up) => {
      let text = '';
      up.on('data', (d) => (text += d));
      up.on('end', () => resolve({ status: up.statusCode ?? 0, text }));
    });
    r.on('error', reject);
    r.setTimeout(30_000, () => r.destroy(new Error('timeout')));
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

const maskEmail = (e) => (typeof e === 'string' && e.includes('@') ? `${e.slice(0, 2)}***@${e.split('@')[1]}` : undefined);

// Stable, non-secret account identity for clients that filter personal subscriptions.
// A masked email is not an identity: different subscribers may share that display label.
function quotaAccountId(provider, email) {
  if (!['claude', 'codex'].includes(provider) || typeof email !== 'string' || !email.includes('@')) return undefined;
  return createHash('sha256').update(`${provider}\0${email.trim().toLowerCase()}`).digest('hex');
}

// Last good figures per account, kept on disk so a restart does not blank the page or make every
// account ask its provider again at once. { "<type>:<auth_index>": { usage, at, nextAt } }
const QUOTA_STATE_FILE = CONFIG.quotaStateFile ?? '/opt/cliproxy/access-gate/quota-last.json';
let quotaState = {};
try { quotaState = JSON.parse(readFileSync(QUOTA_STATE_FILE, 'utf8')) ?? {}; } catch {}
const RATE_LIMIT_BACKOFF_MS = 15 * 60_000;

/**
 * One account's quota entry. Asks the provider only when its interval has passed (or after a 429
 * backoff); otherwise, and when the provider fails, answers with the last good figures marked
 * `stale` with `usageAt`. An error is reported only when there are no figures at all.
 */
async function accountQuota(f, src, mgmt, now) {
  const id = `${f.type}:${f.auth_index}`;
  const last = quotaState[id];
  const entry = { provider: f.type, accountId: quotaAccountId(f.type, f.email), account: maskEmail(f.email) ?? f.label ?? f.auth_index, status: f.status };
  const useLast = (error) => {
    if (last?.usage) Object.assign(entry, { usage: last.usage, usageAt: last.at, stale: Boolean(error) || undefined });
    else if (error) entry.error = error;
    return entry;
  };
  if (last && now < (last.nextAt ?? 0)) return useLast(last.error);
  const header = { ...src.header };
  if (f.type === 'codex' && f.id_token?.chatgpt_account_id) header['Chatgpt-Account-Id'] = f.id_token.chatgpt_account_id;
  let error;
  try {
    const r = JSON.parse((await local('POST', '/v0/management/api-call', mgmt, { authIndex: f.auth_index, method: 'GET', url: src.url, header })).text);
    const status = Number(r.status_code ?? 0);
    const body = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    if (status >= 200 && status < 300) {
      const usage =
        f.type === 'claude'
          ? Object.fromEntries(Object.entries(body ?? {}).filter(([, v]) => v && typeof v === 'object' && 'utilization' in v))
          : { plan_type: body?.plan_type, rate_limit: body?.rate_limit, credits: body?.credits };
      quotaState[id] = { usage, at: new Date(now).toISOString(), nextAt: now + src.minIntervalMs };
      recordQuota(f, { usage });
      return Object.assign(entry, { usage, usageAt: quotaState[id].at });
    }
    error = status === 429 ? 'rate limited by provider' : `upstream ${status}`;
    recordQuota(f, { error });
    quotaState[id] = { ...(last ?? {}), error, nextAt: now + (status === 429 ? RATE_LIMIT_BACKOFF_MS : src.minIntervalMs) };
  } catch (e) {
    error = String(e.message ?? e).slice(0, 200);
    quotaState[id] = { ...(last ?? {}), error, nextAt: now + src.minIntervalMs };
    recordQuota(f, { error });
  }
  return useLast(error);
}

/** One quota-history line for a provider answer (QUOTA_HISTORY_DIR only). */
function recordQuota(f, { usage, error }) {
  if (!QUOTA_HISTORY_DIR) return;
  const ts = new Date().toISOString();
  appendDaily(QUOTA_HISTORY_DIR, quotaHistoryLine({ ts, provider: f.type, email: f.email, account: f.label ?? f.auth_index, usage, error }));
}

// Readings another gateway instance published (CONFIG.extraQuotaFiles, e.g. SDN on 8318): each new
// reading is recorded once, keyed by account and its usageAt.
const extraRecorded = new Map(); // accountId -> usageAt
function recordExtraQuota() {
  if (!QUOTA_HISTORY_DIR) return;
  for (const p of CONFIG.extraQuotaFiles ?? []) {
    let extra;
    try { extra = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
    for (const a of Array.isArray(extra?.accounts) ? extra.accounts : []) {
      if (!a?.accountId || !a.usage || !a.usageAt || !QUOTA_SOURCES[a.provider]) continue;
      if (extraRecorded.get(a.accountId) === a.usageAt) continue;
      // After a restart, readings already in today's file are not written again.
      if (!extraRecorded.has(a.accountId) && extraSeenToday(a)) { extraRecorded.set(a.accountId, a.usageAt); continue; }
      extraRecorded.set(a.accountId, a.usageAt);
      const line = quotaHistoryLine({ ts: a.usageAt, provider: a.provider, account: a.account, usage: a.usage, source: typeof extra.source === 'string' ? extra.source.slice(0, 32) : 'extra' });
      appendDaily(QUOTA_HISTORY_DIR, { ...line, accountId: a.accountId });
    }
  }
}

function extraSeenToday(a) {
  return readDays(QUOTA_HISTORY_DIR, 1).some((r) => r.accountId === a.accountId && r.ts === a.usageAt);
}

let authFiles = { at: 0, map: new Map() }; // auth_index -> account, for the account ledger

async function buildQuota() {
  const mgmt = `Bearer ${MGMT_KEY}`;
  const now = Date.now();
  const files = JSON.parse((await local('GET', '/v0/management/auth-files', mgmt)).text).files ?? [];
  authFiles = { at: now, map: authIndexMap(files) };
  const accounts = [];
  for (const f of files) {
    const src = QUOTA_SOURCES[f.type];
    if (!src || f.disabled) continue;
    accounts.push(await accountQuota(f, src, mgmt, now));
  }
  try { writeFileSync(QUOTA_STATE_FILE, JSON.stringify(quotaState), { mode: 0o600 }); } catch {}
  return { observedAt: new Date(now).toISOString(), accounts };
}

// One build at a time: the history timer and /v1/_msk/quota share it (and its provider calls).
let quotaBuild = null;
function refreshQuota() {
  quotaBuild ??= buildQuota()
    .then((body) => { quotaCache = { at: Date.now(), body }; return body; })
    .finally(() => { quotaBuild = null; });
  return quotaBuild;
}

let quotaCache = { at: 0, body: null };
async function quota(req, res) {
  const auth = req.headers.authorization ?? '';
  // Valid gateway API key = the gateway itself accepts it.
  if (!/^Bearer \S{8,}$/.test(auth) || (await local('GET', '/v1/models', auth).catch(() => ({ status: 0 }))).status !== 200) {
    return deny(res, 401, 'valid gateway API key required');
  }
  if (!quotaCache.body || Date.now() - quotaCache.at > 60_000) await refreshQuota();
  // SDN_QUOTA_V1: for listed viewers only, add accounts another gateway instance published
  // (the YooMD Claude login lives on 8318 since 10-17). Any failure keeps this gate's own answer.
  let body = quotaCache.body;
  try {
    const viewers = new Set((CONFIG.extraQuotaViewers ?? []).map((v) => String(v).toLowerCase()));
    const owner = viewers.size ? keyOwner(auth.slice(7))?.toLowerCase() : null;
    if (owner && viewers.has(owner)) {
      const extras = [];
      for (const p of CONFIG.extraQuotaFiles ?? []) { try { extras.push(JSON.parse(readFileSync(p, 'utf8'))); } catch {} }
      if (extras.length) body = { ...body, accounts: mergeExtraQuota(body.accounts ?? [], extras, Date.now(), new Set(Object.keys(QUOTA_SOURCES))) };
    }
  } catch {}
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// GET /v1/_msk/agent-usage?agent=sdn: what one agent used, for agents that run outside the gateway
// (e.g. the SDN Agent on Dr. Yoo's Cursor plan, which needs its own shell tools). The agent appends
// one line per run to <dir>/<agent>.jsonl ({ts, provider, model, ok, ms, in, out, cacheRead,
// cacheWrite}; never content) and may write <agent>-plan.json (its subscription's overall usage).
const AGENT_USAGE_DIR = CONFIG.agentUsageDir ?? '/var/lib/msk-agent-usage';
const AGENT_IDS = new Set(CONFIG.agentUsageAgents ?? ['sdn']);

export function summarizeAgentUsage(lines, now = Date.now()) {
  const DAY = 86_400_000;
  const blank = () => ({ runs: 0, failed: 0, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, ms: 0 });
  const add = (t, r) => {
    t.runs += 1; if (!r.ok) t.failed += 1;
    for (const k of ['in', 'out', 'cacheRead', 'cacheWrite', 'ms']) t[k] += Number.isFinite(r[k]) ? r[k] : 0;
  };
  const totals = { d7: blank(), d30: blank() };
  const days = {}; const models = {};
  for (const line of lines) {
    let r; try { r = JSON.parse(line); } catch { continue; }
    const t = Date.parse(r?.ts);
    if (!Number.isFinite(t) || t > now + DAY || now - t > 30 * DAY) continue;
    add(totals.d30, r);
    if (now - t <= 7 * DAY) add(totals.d7, r);
    const day = new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    add((days[day] ??= blank()), r);
    add((models[`${r.provider ?? 'unknown'}|${r.model ?? 'unknown'}`] ??= blank()), r);
  }
  return {
    totals,
    days: Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, v]) => ({ day, ...v })),
    models: Object.entries(models).map(([k, v]) => ({ provider: k.split('|')[0], model: k.split('|').slice(1).join('|'), ...v })).sort((a, b) => b.runs - a.runs),
  };
}

async function agentUsage(req, res) {
  const auth = req.headers.authorization ?? '';
  if (!/^Bearer \S{8,}$/.test(auth) || (await local('GET', '/v1/models', auth).catch(() => ({ status: 0 }))).status !== 200) {
    return deny(res, 401, 'valid gateway API key required');
  }
  const agent = new URL(req.url, 'http://x').searchParams.get('agent') ?? '';
  if (!AGENT_IDS.has(agent)) return deny(res, 404, 'unknown agent');
  let lines = [];
  try { lines = readFileSync(`${AGENT_USAGE_DIR}/${agent}.jsonl`, 'utf8').split('\n').filter(Boolean); } catch {}
  let plan = null;
  try { plan = JSON.parse(readFileSync(`${AGENT_USAGE_DIR}/${agent}-plan.json`, 'utf8')); } catch {}
  const body = { agent, observedAt: new Date().toISOString(), firstRecordAt: (() => { try { return JSON.parse(lines[0]).ts; } catch { return null; } })(), ...summarizeAgentUsage(lines), plan };
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/* ------------------------------------------------- history timers (CONFIG.history) */

let statsCheckedAt = 0;
/** The account ledger needs the gateway's usage queue, which only fills with usage statistics on. */
async function ensureUsageStatistics() {
  if (Date.now() - statsCheckedAt < 5 * 60_000) return;
  statsCheckedAt = Date.now();
  const mgmt = `Bearer ${MGMT_KEY}`;
  const got = await local('GET', '/v0/management/usage-statistics-enabled', mgmt);
  if (got.status !== 200 || JSON.parse(got.text)['usage-statistics-enabled'] === true) return;
  const put = await local('PUT', '/v0/management/usage-statistics-enabled', mgmt, { value: true });
  console.log(`history: gateway usage statistics were off; turned on for the account ledger (${put.status})`);
}

const QUEUE_BATCH = 500;
async function drainUsageQueue() {
  await ensureUsageStatistics().catch(() => {});
  const mgmt = `Bearer ${MGMT_KEY}`;
  if (Date.now() - authFiles.at > 5 * 60_000) {
    try {
      const files = JSON.parse((await local('GET', '/v0/management/auth-files', mgmt)).text).files ?? [];
      authFiles = { at: Date.now(), map: authIndexMap(files) };
    } catch {}
  }
  // The queue keeps records ~60 s (redis-usage-queue-retention-seconds); drained far more often.
  for (let i = 0; i < 20; i++) {
    const r = await local('GET', `/v0/management/usage-queue?count=${QUEUE_BATCH}`, mgmt);
    if (r.status !== 200) return;
    const items = JSON.parse(r.text);
    if (!Array.isArray(items) || !items.length) return;
    const records = items
      .map((x) => { if (typeof x !== 'string') return x; try { return JSON.parse(x); } catch { return null; } })
      .filter((x) => x && typeof x === 'object');
    for (const q of records) appendDaily(ACCOUNT_DIR, ledgerLine(q, { auths: authFiles.map, maskKey }));
    ACCOUNT_MATCHER.offer(records, authFiles.map);
    if (items.length < QUEUE_BATCH) return;
  }
}

let draining = null;
let drainTimer = null;
function drainOnce() {
  draining ??= drainUsageQueue()
    .catch((e) => console.error(`history: usage queue drain failed: ${e.message}`))
    .finally(() => { draining = null; });
  return draining;
}
/** Soon after a request ends: its record is usually on the queue within a second. */
function scheduleDrain() {
  if (drainTimer) return;
  drainTimer = setTimeout(() => { drainTimer = null; drainOnce(); }, 1500);
}

if (ACCOUNT_DIR) setInterval(drainOnce, HISTORY.drainIntervalMs ?? 10_000);
if (QUOTA_HISTORY_DIR) {
  const takeReadings = () => {
    refreshQuota().catch((e) => console.error(`history: quota reading failed: ${e.message}`));
    try { recordExtraQuota(); } catch {}
  };
  setTimeout(takeReadings, 30_000);
  setInterval(takeReadings, Math.max(HISTORY.quotaIntervalMs ?? 10 * 60_000, 60_000));
}

// systemd stops the gate with SIGTERM: write the usage lines still waiting for their account.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    ACCOUNT_MATCHER?.flush();
    process.exit(0);
  });
}

function route(path) {
  if (path === '/v1/_msk/quota') return { local: 'quota', open: true };
  if (path === '/v1/_msk/agent-usage') return { local: 'agent-usage', open: true };
  if (path === '/v1/_msk/usage') return { local: 'usage', open: true };
  if (path === '/v1' || path.startsWith('/v1/')) return { port: UPSTREAM.gateway, open: true };
  if (path === '/_bridge/auth/whoami') return { local: 'whoami' };
  if (path === '/_bridge/usage') return { local: 'console-usage' };
  if (path === '/_bridge/quota-history') return { local: 'quota-history' };
  if (path.startsWith('/_bridge/cursor/')) return { port: UPSTREAM.cursor };
  if (path.startsWith('/_bridge/foundry/')) return { port: UPSTREAM.foundry, inject: true };
  if (/^\/v\d+\/management(\/|$)/.test(path)) return { port: UPSTREAM.gateway, inject: true };
  return { port: UPSTREAM.gateway };
}

function forwardHeaders(req, inject) {
  const headers = { ...req.headers };
  // Never trust identity headers from outside the gate.
  for (const name of Object.keys(headers)) if (name.startsWith('x-gateway-')) delete headers[name];
  if (inject) headers.authorization = `Bearer ${MGMT_KEY}`;
  return headers;
}

function deny(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: message }));
}

const server = createServer(async (req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  const target = route(path);
  let user = null;
  if (target.local === 'usage') {
    if (!ENTRA || req.method !== 'GET') return deny(res, 404, 'not found');
    return usageReport(req, res).catch(() => deny(res, 502, 'usage unavailable'));
  }
  if (!target.open) {
    user = await accessUser(req);
    if (!user) return deny(res, 401, 'sign in through Microsoft (Cloudflare Access) required');
  } else if (!(await applyEntra(req).catch(() => false))) {
    return deny(res, 401, 'Microsoft token rejected (expired, wrong tenant/audience/scope, or user not allowed on the gateway)');
  }
  if (target.local === 'quota') {
    if (req.method !== 'GET') return deny(res, 405, 'GET only');
    return quota(req, res).catch(() => deny(res, 502, 'quota unavailable'));
  }
  if (target.local === 'agent-usage') {
    if (req.method !== 'GET') return deny(res, 405, 'GET only');
    return agentUsage(req, res).catch(() => deny(res, 502, 'agent usage unavailable'));
  }
  if (target.local === 'console-usage') {
    if (req.method !== 'GET') return deny(res, 405, 'GET only');
    try { return consoleUsageReport(req, res); } catch { return deny(res, 502, 'usage unavailable'); }
  }
  if (target.local === 'quota-history') {
    if (req.method !== 'GET') return deny(res, 405, 'GET only');
    try { return consoleQuotaHistory(req, res); } catch { return deny(res, 502, 'quota history unavailable'); }
  }
  if (target.local === 'whoami') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ gateway: true, email: user }));
  }
  const v1 = target.open && path.startsWith('/v1/');
  // Enforce mode holds Entra callers to their app's account: read the body, then rewrite or refuse.
  // An app with its own gateway instance needs the body in any mode: its model picks the instance.
  const routable = v1 && req.mskUser ? upstreamApp(APP_ACCOUNTS, appCaller(req)) : null;
  let body = null;
  if (v1 && req.mskUser && (APP_ACCOUNTS.mode === 'enforce' || routable)) {
    req.mskStarted = Date.now();
    // A compressed body would hide the model from the check.
    if (!/^(identity)?$/i.test(String(req.headers['content-encoding'] ?? '').trim())) {
      return deny(res, 415, APP_ACCOUNTS.mode === 'enforce'
        ? 'compressed request bodies are not accepted while app accounts are enforced'
        : `compressed request bodies are not accepted from the ${routable.name} app`);
    }
    let raw;
    try { raw = await readBody(req); } catch { return deny(res, 413, 'request body unreadable or too large'); }
    const plan = appPlan(req, raw);
    req.mskAppLog = plan.log;
    req.mskHead = raw.toString('utf8', 0, Math.min(raw.length, 65536));
    if (plan.action === 'refuse') {
      writeUsage({ ts: new Date().toISOString(), user: callerLabel(req), key: maskKey(requestKey(req)), path, model: plan.log.appModel ?? null, status: 403, ms: 0, ...plan.log });
      return deny(res, 403, plan.message);
    }
    body = plan.action === 'rewrite' ? plan.body : raw;
  } else if (v1) {
    tapRequest(req);
  }
  const headers = forwardHeaders(req, target.inject);
  // trackUsage reads the token counts from the reply, so the gateway must not compress it.
  if (v1) headers['accept-encoding'] = 'identity';
  let port = target.port;
  const routed = routable && body && upstreamFor(APP_ACCOUNTS, { ...appCaller(req), model: bodyModel(body) });
  if (routed) {
    const key = upstreamKey(routed.keyFile);
    // Never fall back to the shared gateway: that would put this app's people on another account.
    if (!key) {
      if (Date.now() - upstreamKeyWarnedAt > 60_000) {
        upstreamKeyWarnedAt = Date.now();
        console.error(`app ${routed.app}: upstream key file ${routed.keyFile} missing, empty or invalid (must hold one key); its requests get 503`);
      }
      return deny(res, 503, `${routed.app.toUpperCase()} gateway key unavailable`);
    }
    port = routed.port;
    req.mskUpstream = routed.app;
    // Only the forwarded copy: req.headers keeps the person's own key for the usage record.
    if (req.mskCredHeader === 'x-api-key') {
      headers['x-api-key'] = key;
      delete headers.authorization;
    } else {
      headers.authorization = `Bearer ${key}`;
      delete headers['x-api-key'];
    }
  }
  if (body) {
    delete headers['transfer-encoding'];
    headers['content-length'] = String(body.length);
  }
  let upstream;
  try {
    upstream = httpRequest(
      { host: HOST, port, method: req.method, path: req.url, headers },
      (up) => {
        if (v1) trackUsage(req, up, path);
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      }
    );
  } catch {
    // A header value http.request rejects throws here; uncaught, it would stop the whole gate.
    return deny(res, 502, 'upstream unavailable');
  }
  upstream.on('error', () => (res.headersSent ? res.destroy() : deny(res, 502, 'upstream unavailable')));
  if (body) upstream.end(body);
  else req.pipe(upstream);
});

// WebSocket upgrades (e.g. the Responses API websocket) pass straight through.
server.on('upgrade', async (req, socket, head) => {
  const path = (req.url ?? '/').split('?')[0];
  const target = route(path);
  if (!target.port || (!target.open && !(await accessUser(req)))) return socket.destroy();
  if (target.open && !(await applyEntra(req).catch(() => false))) return socket.destroy();
  // A websocket's model is chosen inside the session, out of the gate's sight: enforce mode lets an
  // Entra caller open one only if their app allows it. Shadow mode just logs.
  if (target.open && path.startsWith('/v1') && req.mskUser && APP_ACCOUNTS.mode !== 'off') {
    const plan = appPlan(req, '', true);
    writeUsage({ ts: new Date().toISOString(), user: callerLabel(req), key: maskKey(requestKey(req)), path, model: null, status: plan.action === 'refuse' ? 403 : 101, websocket: true, ...plan.log });
    if (plan.action === 'refuse') return socket.end('HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n' + JSON.stringify({ error: plan.message }));
  }
  const upstream = connect(target.port, HOST, () => {
    const headers = forwardHeaders(req, target.inject);
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

server.requestTimeout = 0; // long streams are fine; upstreams enforce their own limits
server.listen(PORT, HOST, () => console.log(`access-gate listening on http://${HOST}:${PORT} (app accounts: ${APP_ACCOUNTS.mode}; history: quota ${QUOTA_HISTORY_DIR ? 'on' : 'off'}, accounts ${ACCOUNT_DIR ? 'on' : 'off'})`));
