# AI gateway (ai.musculoskeletalmso.com)

Shared CLIProxyAPI gateway on openclaw-vm, reached through a Cloudflare Tunnel.

| Piece | Where on openclaw-vm | Listens |
| --- | --- | --- |
| CLIProxyAPI (`install-gateway.sh`) | `/opt/cliproxy`, `cliproxy.service`, user `cliproxy` | 127.0.0.1:8317 |
| Cursor bridge (`cursor-bridge.mjs`) | `/opt/cliproxy/cursor-bridge`, `cursor-bridge.service` | 127.0.0.1:8319 |
| Foundry usage (`foundry-usage.mjs`) | `/opt/cliproxy/foundry-usage`, `foundry-usage.service` | 127.0.0.1:8320 |
| Access gate (`access-gate.mjs`) | `/opt/cliproxy/access-gate`, `access-gate.service` | 127.0.0.1:8316 |
| Tunnel (`cloudflare.mjs create`) | `cloudflared.service`, tunnel `openclaw-ai-gateway` | outbound only |

Routing: the tunnel sends the whole host to access-gate, which verifies the Cloudflare Access JWT (RS256, console app audience, allowed emails) on everything except `/v1/*`, injects the management key for `/v8/management/*` and `/_bridge/foundry/*`, and routes `/_bridge/cursor/*` to 8319, `/_bridge/foundry/*` to 8320, the rest to 8317. The console auto-logs in via `/_bridge/auth/whoami`, so Microsoft sign-in is the only login.

Access (Cloudflare Zero Trust, Entra sign-in): the whole host requires sign-in as
AxelM@musculoskeletalmso.com, mso@musculoskeletalmso.com or yoomd@sdneurosurgery.com,
except `/v1/*`, which is bypassed and protected by per-user gateway API keys.

Secrets live in Key Vault `SDN-SharedVault`: `ai-gateway-management-key`,
`ai-gateway-key-axel`, `ai-gateway-key-yoomd` (also `/root/cliproxy-keys.txt` on the VM).
Accounts (OAuth files) live only in `/opt/cliproxy/auths`. Cursor CLI login is the
`cliproxy` user's (`~/.config/cursor/auth.json`).

Add a user: add a key to `access.api-keys` with `PUT /v0/management/api-keys` (full list; read it first with GET)
and store it as `ai-gateway-key-<name>` in Key Vault. Console access additionally needs
their email in the Access app policy (`cloudflare.mjs`, `ALLOW`).

Member portal: key `ai-gateway-key-member-portal` (label "member-portal (AI usage page)") reads `/v1/_msk/quota` for the SDN AI usage page (2026-10-07).

Quota (`/v1/_msk/quota`): Claude accounts are asked at most every 5 minutes, Codex every minute; a 429 backs that account off for 15 minutes. The last good figures per account are kept in `/opt/cliproxy/access-gate/quota-last.json` (survives restarts) and returned with `stale: true` and `usageAt` while the provider refuses.

## History: quota over time and the serving account

Configured by the `history` block in `/opt/cliproxy/access-gate/config.json` (logic in `usage-history.mjs`). Without the block both parts are off.

```json
"history": {
  "quotaDir": "/opt/cliproxy/access-gate/quota-history",
  "quotaIntervalMs": 600000,
  "accountDir": "/opt/cliproxy/access-gate/accounts"
}
```

- **Quota history (`quotaDir`):** every answer the gate gets from a provider's usage endpoint is appended to `quota-history/YYYY-MM-DD.jsonl` (UTC days): `ts`, `provider`, `accountId`, masked `account`, then `ok: true` with `windows` (`{ five_hour: { pct, resetsAt }, seven_day: … }`; Codex `primary`/`secondary` with `windowHours`) or `ok: false` with the `error` (e.g. `rate limited by provider`, `upstream 401`). The gate takes a reading by itself every `quotaIntervalMs` (default 10 min, minimum 1 min); the per-provider minimum intervals and the 15-minute 429 backoff still apply, so Claude is never asked more than every 5 minutes. Readings another instance publishes (`extraQuotaFiles`, the SDN gateway on 8318) are recorded once each, with `source`.
- **Account ledger (`accountDir`):** CLIProxyAPI puts one record per upstream attempt on its usage queue, naming the auth file that served it. The gate drains `GET /v0/management/usage-queue` every 10 s (the queue keeps records ~60 s) into `accounts/YYYY-MM-DD.jsonl`: `ts`, `provider`, masked `account`, `accountId`, masked client `key`, `model`, `failed`, `latencyMs` and token counts. Retries appear as separate attempts; Responses-API websocket traffic, which the usage lines miss, is included. The queue only fills while `usage-statistics-enabled` is on, so the gate turns it on (checked every 5 min, logged).
- **Account on the usage lines:** a `/v1` request served by this gateway waits up to 20 s for its queue record and is then logged with `account` and `accountId` (`null` if no record matched). Matching uses the client key, start and end time, and model; concurrent requests on the same key and model are paired by timing, so treat the per-line account as best effort and the ledger as the per-account total. Requests routed to another instance (`upstream`) keep that field instead. On stop (SIGTERM) waiting lines are written without an account.
- **Reading it:** `GET /_bridge/quota-history?days=N` (console sign-in, up to 90 days) returns readings grouped per account. `/_bridge/usage` and `/v1/_msk/usage` add `accounts` (totals per serving account from the ledger) and, per person, `accounts` (request count per account).
- Nothing deletes old day files; each is small (quota: ~1 KB per reading; ledger: ~400 B per attempt).

Agent usage (`/v1/_msk/agent-usage?agent=sdn`, any valid gateway key): totals for agents that run outside the gateway. The agent appends one line per run (ts, provider, model, ok, ms, in, out, cacheRead, cacheWrite; never content) to `/var/lib/msk-agent-usage/<agent>.jsonl` (owner azureuser, group cliproxy, 2750) and may save `<agent>-plan.json` (its subscription usage). Allowed agents: config `agentUsageAgents` (default sdn).

## Keyless access for msk (Entra sign-in) and per-person usage

Added 2026-10-02. Configured by the `entra` block in `/opt/cliproxy/access-gate/config.json`.

- **Signing in with a Microsoft token on `/v1`:**
  - API clients may send a Microsoft Entra access token instead of an API key, either as `Authorization: Bearer` or as `x-api-key`. The token is for app "MSK Agent Kit" (`ae407aea-...`), scope `gateway.use`.
  - The gate verifies the signature against the tenant keys, the issuer, the tenant, the audience, the scope and the expiry, then checks `entra.allowedUsers` (a list of UPNs, or `"*"`).
  - It then swaps in that person's own gateway key. The key is created on first use as `sk-msk-u-<name>-...`, added to `access.api-keys` through the management API (`GET`/`PUT /v0/management/api-keys`; the gateway saves its own config and takes the key at once), and recorded in `user-keys.json`. Do not edit the key list in `config.yaml` by hand: the gateway rewrites it as a one-line list, and a file replaced by rename is not hot-reloaded. Add keys with that same management call.
  - Nobody holds a key, and disabling the Entra account ends access.
- **Usage:** every `/v1` request is logged to `/opt/cliproxy/access-gate/usage/YYYY-MM-DD.jsonl`.
  - Each line records the person (Entra users by UPN; key clients by `keyLabels` or a key prefix), the model, the status, and input, cached, cache-write and output tokens, read from the response stream. The gate asks the gateway for uncompressed `/v1` replies (`accept-encoding: identity`), because token counts cannot be read from a compressed one; lines from before this change have `null` tokens for clients that accept compression (use the `accounts/` ledger for those days).
  - Each line also records the key used, masked (`sk-msk-u-<name>-…last4` or `<first 8>…last4`). The full key is never logged.
  - `GET /v1/_msk/usage?days=N` returns totals per person (`users`) and per key (`keys`). It is for `entra.admins` only and checks their Microsoft token.
  - `GET /_bridge/usage?days=N` returns the same report to the console (Microsoft sign-in through Cloudflare Access). The console shows it on the **Gateway Usage** page (`#/usage`): totals, one table per person and one per API key.
  - The key table lists every key in `access.api-keys`, including unused ones, and flags keys that have traffic but are no longer configured. Lines logged before keys were recorded are attributed via `keyLabels` and `user-keys.json`.
- **Adding a person:** add their UPN to `entra.allowedUsers` and restart `access-gate`. Their key is created automatically the first time they use msk in clean mode.
- **API keys are unchanged:** existing keys, the bots and Cursor keep working as before.

## App accounts: each person held to their app's model account

Configured by the `appAccounts` block in `/opt/cliproxy/access-gate/config.json` (logic in `app-accounts.mjs`). Without the block the feature is off, so deploying the code alone changes nothing.

```json
"appAccounts": {
  "mode": "shadow",
  "appHeader": "x-msk-app",
  "rewriteModels": ["claude-*"],
  "apps": {
    "sdn": { "role": "msk.app.sdn", "prefixes": ["yoo"] },
    "mso": { "role": "msk.app.mso", "prefixes": ["mso"], "passthrough": ["gpt-*", "codex-*"], "websocket": true }
  }
}
```

- **Which app:** for a `/v1` request signed in with an Entra token, the gate reads the token's `roles` claim. The app is the one named in the `appHeader` header, if the caller holds that app's role; otherwise the one app whose role they hold. A caller with several app roles and no header, or with none, is refused.
- **Which account:** a plain model id matching `rewriteModels` (per app or global; default `claude-*`) is pinned to the app's first prefix (`claude-…` becomes `yoo/claude-…` for sdn). A `<prefix>/<model>` id for the app's own prefix is allowed; a prefix that belongs to another app is refused. Models in `passthrough` keep the gateway's own routing (GPT models on the Codex account). Anything else is refused.
- **WebSockets** (the Responses API websocket) carry the model inside the session, where the gate cannot see it. An app may open them only with `"websocket": true`.
- **Modes:**
  - `off`: no checks, no extra log fields.
  - `shadow` (default when the block exists): nothing about the request changes. Each usage line gains `app`, `appMode`, `appDecision` (`allow`, `would-rewrite`, `would-refuse`), `appAccount` (the prefix, or `routed`), `appModel` (the model id enforce would send) and `appReason` for refusals.
  - `enforce`: the gate reads the whole body (up to 64 MB; compressed bodies are refused), rewrites `model`, and answers refusals with `403 {"error": "..."}`. Refusals are logged with status 403 and `appDecision: "refuse"`.
- **Shared API keys are unchanged in every mode:** callers that send a gateway API key instead of an Entra token (the named personal keys, bots, Cursor, the member portal) are never checked or rewritten, and are logged with `app: "legacy"`.

Shadow → enforce:

1. Deploy `access-gate.mjs` and `app-accounts.mjs` side by side, back up the live `config.json`, add the block with `"mode": "shadow"`, and restart `access-gate`. The journal line `access-gate listening … (app accounts: shadow)` confirms it.
2. Let it run, then count decisions per person and app (no message text is logged), e.g. `jq -r '[.user, .app, .appDecision] | @tsv' usage/*.jsonl | sort | uniq -c`. Expect no `would-refuse` for real users; fix role assignments or clients that do not send the header first.
3. Set `"mode": "enforce"` and restart. To back out, set `"shadow"` (or remove the block) and restart.
