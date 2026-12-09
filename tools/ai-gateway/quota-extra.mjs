// quota-extra.mjs (SDN_QUOTA_V1, 2026-10-20): merge quota entries that another gateway instance
// published to a file (e.g. the SDN CLIProxyAPI on 8318, written by sdn-quota.mjs) into this gate's
// /v1/_msk/quota answer. The file holds only non-secret usage figures, never keys or tokens.

const STALE_AFTER_MS = 20 * 60_000; // helper runs every 5 min; older figures are flagged stale
const DROP_AFTER_MS = 24 * 60 * 60_000; // a day-old file is ignored entirely
const FIELDS = ['provider', 'accountId', 'account', 'status', 'usage', 'usageAt', 'stale', 'error'];

/**
 * Returns `accounts` plus the entries from each `extras` file object ({ observedAt, source, accounts }).
 * An entry is skipped when its provider is not in `providers`, or when an account with the same
 * accountId is already present with figures (an entry without figures is replaced by one with them).
 */
export function mergeExtraQuota(accounts, extras, now, providers) {
	const out = [...accounts];
	const at = new Map(out.map((a, i) => [a?.accountId, i]).filter(([id]) => id));
	for (const extra of extras) {
		if (!extra || typeof extra !== 'object' || !Array.isArray(extra.accounts)) continue;
		const age = now - Date.parse(extra.observedAt);
		if (!Number.isFinite(age) || age < -5 * 60_000 || age > DROP_AFTER_MS) continue;
		for (const a of extra.accounts) {
			if (!a || typeof a !== 'object' || !providers.has(a.provider)) continue;
			const prev = a.accountId ? at.get(a.accountId) : undefined;
			// This gate's own entry wins, unless it has no figures and the other one does.
			if (prev !== undefined && (out[prev]?.usage || !a.usage)) continue;
			const entry = {};
			for (const k of FIELDS) if (a[k] !== undefined) entry[k] = a[k];
			if (age > STALE_AFTER_MS && entry.usage) entry.stale = true;
			entry.source = typeof extra.source === 'string' ? extra.source.slice(0, 32) : 'extra';
			if (prev !== undefined) out[prev] = entry;
			else { out.push(entry); if (a.accountId) at.set(a.accountId, out.length - 1); }
		}
	}
	return out;
}
