// usage-history.mjs: history the access gate keeps beyond its per-request usage lines.
//
// 1. Quota history: every quota reading the gate takes from a provider (and every refusal) is
//    appended to <quotaDir>/YYYY-MM-DD.jsonl, so past 5-hour/7-day utilization can be charted.
// 2. Account usage: the gateway (CLIProxyAPI) publishes one record per upstream attempt on its
//    usage queue, naming the account (auth file) that served it. The gate drains that queue into
//    <accountDir>/YYYY-MM-DD.jsonl (per-account token ledger) and matches each record to the gate's
//    own usage line, which gains `account`/`accountId`.
//
// Lines hold figures and masked identities only: never tokens, keys, prompts or full emails.

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';

const DAY_MS = 86_400_000;

const num = (v) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

export const maskEmail = (e) =>
  typeof e === 'string' && e.includes('@') ? `${e.slice(0, 2)}***@${e.split('@')[1]}` : undefined;

/** Same id the quota endpoint uses: sha256 of provider and lower-cased email. */
export function accountIdFor(provider, email) {
  if (typeof provider !== 'string' || !provider || typeof email !== 'string' || !email.includes('@')) return undefined;
  return createHash('sha256').update(`${provider}\0${email.trim().toLowerCase()}`).digest('hex');
}

export const keyHash = (k) => (k ? createHash('sha256').update(String(k)).digest('hex').slice(0, 32) : '');

/** Append one JSON line to <dir>/<UTC day of rec.ts>.jsonl. Never throws. */
export function appendDaily(dir, rec) {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(`${dir}/${String(rec.ts).slice(0, 10)}.jsonl`, `${JSON.stringify(rec)}\n`);
    return true;
  } catch (e) {
    console.error(`history write failed (${dir}): ${e.message}`);
    return false;
  }
}

/** Parsed lines of the last `days` UTC day files (today included), oldest day first. */
export function readDays(dir, days, now = Date.now()) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(now - i * DAY_MS).toISOString().slice(0, 10);
    let text = '';
    try { text = readFileSync(`${dir}/${day}.jsonl`, 'utf8'); } catch { continue; }
    for (const l of text.split('\n')) {
      if (!l) continue;
      try { out.push(JSON.parse(l)); } catch {}
    }
  }
  return out;
}

/* ------------------------------------------------------------------ quota history */

/**
 * Utilization windows of one quota reading: { <window>: { pct, resetsAt, windowHours? } }.
 * Claude: every usage entry with a numeric `utilization` (five_hour, seven_day, ...).
 * Codex: rate_limit primary/secondary windows (`used_percent`).
 */
export function quotaWindows(provider, usage) {
  const out = {};
  if (!usage || typeof usage !== 'object') return out;
  if (provider === 'codex') {
    const rl = usage.rate_limit;
    for (const [name, w] of [['primary', rl?.primary_window], ['secondary', rl?.secondary_window]]) {
      const pct = num(w?.used_percent);
      if (pct === null) continue;
      const secs = num(w?.limit_window_seconds);
      const reset = num(w?.reset_at);
      out[name] = {
        pct,
        resetsAt: reset ? new Date(reset * 1000).toISOString() : null,
        ...(secs ? { windowHours: Math.round((secs / 3600) * 10) / 10 } : {}),
      };
    }
    return out;
  }
  for (const [k, v] of Object.entries(usage)) {
    const pct = num(v?.utilization);
    if (pct === null) continue;
    out[k] = { pct, resetsAt: typeof v.resets_at === 'string' ? v.resets_at : null };
  }
  return out;
}

/** The history line for one provider answer: figures on success, the refusal otherwise. */
export function quotaHistoryLine({ ts, provider, email, account, usage, error, source }) {
  const line = { ts, provider, accountId: accountIdFor(provider, email), account: maskEmail(email) ?? account ?? null };
  if (source) line.source = source;
  if (error) return { ...line, ok: false, error: String(error).slice(0, 200) };
  return { ...line, ok: true, windows: quotaWindows(provider, usage) };
}

/**
 * Quota readings of the last `days` days grouped per account, oldest first:
 * { days, generatedAt, accounts: [{ accountId, provider, account, points: [{ ts, windows } | { ts, error }] }] }
 */
export function readQuotaHistory(dir, days, now = Date.now()) {
  const accounts = new Map();
  for (const r of readDays(dir, days, now)) {
    if (!r?.ts || !r.provider) continue;
    const id = r.accountId ?? `${r.provider}:${r.account ?? '?'}`;
    const a = accounts.get(id) ?? { accountId: r.accountId ?? null, provider: r.provider, account: r.account ?? null, points: [] };
    if (r.source) a.source = r.source;
    a.points.push(r.ok ? { ts: r.ts, windows: r.windows ?? {} } : { ts: r.ts, error: r.error ?? 'error' });
    accounts.set(id, a);
  }
  return { days, generatedAt: new Date(now).toISOString(), accounts: [...accounts.values()] };
}

/* ------------------------------------------------------------------ account usage */

/** auth_index -> { provider, email, label } from the gateway's auth-files list. */
export function authIndexMap(files) {
  const m = new Map();
  for (const f of Array.isArray(files) ? files : []) {
    const idx = f?.auth_index ?? f?.authIndex;
    if (idx) m.set(String(idx), { provider: f.type ?? f.provider ?? null, email: f.email ?? null, label: f.label ?? f.name ?? null });
  }
  return m;
}

/**
 * Who served a queue record: masked email and account id for OAuth accounts, otherwise the auth
 * file's label or index. The raw `source` is never returned unless it is an email (then masked).
 */
export function accountOf(q, auths = new Map()) {
  const idx = q?.auth_index ? String(q.auth_index) : '';
  const known = idx ? auths.get(idx) : undefined;
  const provider = q?.provider || known?.provider || null;
  const email = known?.email || (typeof q?.source === 'string' && q.source.includes('@') ? q.source : null);
  return {
    provider,
    account: maskEmail(email) ?? (known?.label ? String(known.label).slice(0, 64) : idx ? `auth:${idx.slice(0, 16)}` : null),
    accountId: accountIdFor(provider, email) ?? null,
  };
}

/** One per-account ledger line for a queue record (an upstream attempt). */
export function ledgerLine(q, { auths, maskKey }) {
  const t = q?.tokens ?? {};
  const ts = Date.parse(q?.timestamp);
  return {
    ts: new Date(Number.isFinite(ts) ? ts : Date.now()).toISOString(),
    ...accountOf(q, auths),
    authType: q?.auth_type || null,
    key: maskKey(q?.api_key ?? ''),
    model: q?.alias || q?.model || null,
    upstreamModel: q?.model && q.model !== q.alias ? q.model : undefined,
    failed: Boolean(q?.failed),
    latencyMs: num(q?.latency_ms),
    inputTokens: num(t.input_tokens) ?? 0,
    outputTokens: num(t.output_tokens) ?? 0,
    cachedInputTokens: num(t.cache_read_tokens) || num(t.cached_tokens) || 0,
    cacheWriteTokens: num(t.cache_creation_tokens) ?? 0,
    reasoningTokens: num(t.reasoning_tokens) ?? 0,
  };
}

const blankTotals = () => ({ requests: 0, failed: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, models: {}, lastUsed: null });

/** Totals per serving account from ledger lines: { <account label>: { provider, accountId, ...totals } }. */
export function summarizeAccounts(lines) {
  const out = {};
  for (const r of lines) {
    const label = r?.account ?? 'unknown';
    const a = (out[label] ??= { provider: r?.provider ?? null, accountId: r?.accountId ?? null, ...blankTotals() });
    a.requests++;
    if (r.failed) a.failed++;
    for (const k of ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']) a[k] += num(r[k]) ?? 0;
    a.models[r.model ?? '?'] = (a.models[r.model ?? '?'] ?? 0) + 1;
    if (r.ts && (!a.lastUsed || r.ts > a.lastUsed)) a.lastUsed = r.ts;
  }
  return out;
}

/**
 * Matches the gate's finished requests to queue records, whichever arrives first. A request waits
 * up to `holdMs` for its record, then is written without an account; an unmatched record is kept as
 * long. Matching needs the same client key and a start time within `windowMs`; among candidates the
 * closest start+end time wins, a different model counting as a far one. Successful attempts are
 * matched before failed ones (a retried request has one of each).
 */
export function createAccountMatcher({ holdMs = 20_000, windowMs = 5_000, now = () => Date.now() } = {}) {
  const pending = new Set(); // { keyHash, startMs, endMs, model, write, timer }
  let records = []; // { kh, qs, qe, model, failed, account, seenAt }

  const settle = (p, account) => {
    if (!pending.delete(p)) return;
    clearTimeout(p.timer);
    p.write(account);
  };

  const sameModel = (a, b) => !a || !b || a === b || String(b).endsWith(`/${a}`) || String(a).endsWith(`/${b}`);

  const match = () => {
    const t = now();
    records = records.filter((r) => t - r.seenAt <= holdMs);
    let matched = 0;
    const rest = [];
    for (const r of [...records].sort((a, b) => Number(a.failed) - Number(b.failed))) {
      let best = null;
      let bestScore = Infinity;
      for (const p of pending) {
        if (p.keyHash !== r.kh || Math.abs(p.startMs - r.qs) > windowMs) continue;
        const score = Math.abs(p.startMs - r.qs) + Math.abs((p.endMs ?? t) - r.qe) + (sameModel(p.model, r.model) ? 0 : windowMs);
        if (score < bestScore) { best = p; bestScore = score; }
      }
      if (best) { settle(best, r.account); matched++; } else rest.push(r);
    }
    records = rest;
    return matched;
  };

  return {
    get size() { return pending.size; },
    get waitingRecords() { return records.length; },
    /** p: { keyHash, startMs, endMs, model, write(account | null) } */
    add(p) {
      p.timer = setTimeout(() => settle(p, null), holdMs);
      p.timer.unref?.();
      pending.add(p);
      return match();
    },
    /** Drained queue records. Returns how many requests got their account now. */
    offer(queueRecords, auths) {
      const t = now();
      for (const q of queueRecords) {
        const kh = keyHash(q?.api_key);
        const qs = Date.parse(q?.timestamp);
        if (!kh || !Number.isFinite(qs)) continue;
        records.push({
          kh, qs, qe: qs + (num(q?.latency_ms) ?? 0), model: q?.alias || q?.model || null,
          failed: Boolean(q?.failed), account: accountOf(q, auths), seenAt: t,
        });
      }
      return match();
    },
    /** Write every waiting request without an account (shutdown). */
    flush() {
      for (const p of [...pending]) settle(p, null);
    },
  };
}
